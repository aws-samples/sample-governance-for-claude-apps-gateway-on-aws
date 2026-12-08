// The admin API transport: with GATEWAY_ADMIN_MTLS_SECRET set, calls present the console's client certificate (core/admin.ts
// mtlsRequest) instead of going through fetch. A real TLS server that demands a client certificate stands in for the
// gateway's 8443 listener; the certificates are made with openssl in a temp dir (skipped when openssl is missing).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as https from 'node:https';
import * as tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { adminGet, adminSend, AdminUnavailable, agentFor, mtlsRequest, parseClientCertificate } from '../../src/core/admin.js';
import type { Aws } from '../../src/core/aws.js';
import { installHarness } from '../harness/setup.js';

const hasOpenssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
interface Pki { ca: string; server: { cert: string; key: string }; client: { cert: string; key: string }; stranger: { cert: string; key: string } }
/** A CA, a server cert for localhost, a client cert from the CA, and a client cert from an unrelated CA. */
function makePki(dir: string): Pki {
  const ssl = (...a: string[]) => execFileSync('openssl', a, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
  const ca = (name: string, cn: string) => ssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes', '-days', '2', '-keyout', `${name}-key.pem`, '-out', `${name}.pem`, '-subj', `/CN=${cn}`, '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
  const leaf = (name: string, cn: string, caName: string, ext: string) => {
    ssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-pkeyopt', 'ec_param_enc:named_curve', '-nodes', '-keyout', `${name}-key.pem`, '-out', `${name}.csr`, '-subj', `/CN=${cn}`);
    writeFileSync(path.join(dir, `${name}.ext`), ext);
    ssl('x509', '-req', '-sha256', '-in', `${name}.csr`, '-CA', `${caName}.pem`, '-CAkey', `${caName}-key.pem`, '-CAcreateserial', '-days', '2', '-out', `${name}.pem`, '-extfile', `${name}.ext`);
  };
  ca('ca', 'test admin CA'); ca('other', 'some other CA');
  leaf('server', 'localhost', 'ca', 'basicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost\n');
  leaf('client', 'claude-gateway-console', 'ca', 'basicConstraints=CA:FALSE\nextendedKeyUsage=clientAuth\n');
  leaf('stranger', 'not-the-console', 'other', 'basicConstraints=CA:FALSE\nextendedKeyUsage=clientAuth\n');
  const read = (f: string) => readFileSync(path.join(dir, f), 'utf8');
  return { ca: read('ca.pem'), server: { cert: read('server.pem'), key: read('server-key.pem') }, client: { cert: read('client.pem'), key: read('client-key.pem') }, stranger: { cert: read('stranger.pem'), key: read('stranger-key.pem') } };
}
const aws = (h: { aws: unknown }) => h.aws as Aws;
interface Seen { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string; peerCn: string | undefined }

describe.skipIf(!hasOpenssl)('admin API over mutual TLS', () => {
  let dir: string, pki: Pki, server: https.Server, origin: string;
  const seen: Seen[] = [];
  let hang = false; // when true the server never answers (timeout path)
  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'console-mtls-'));
    pki = makePki(dir);
    // Like the ALB's verify mode: a client certificate is required and must chain to the trust store.
    server = https.createServer({ cert: pki.server.cert, key: pki.server.key, ca: [pki.ca], requestCert: true, rejectUnauthorized: true }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const peer = (req.socket as tls.TLSSocket).getPeerCertificate();
        seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString(), peerCn: [peer?.subject?.CN ?? []].flat()[0] });
        if (hang) return;
        if (req.url?.startsWith('/v1/organizations/spend_limits')) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'sl_1' }], has_more: false, echo: req.method })); return; }
        res.statusCode = 404; res.end(JSON.stringify({ error: { type: 'not_found_error', message: 'Not found' } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `https://localhost:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); rmSync(dir, { recursive: true, force: true }); });
  const secretJson = () => JSON.stringify({ cert: pki.client.cert, key: pki.client.key, ca: pki.ca });

  describe('parseClientCertificate', () => {
    it('accepts {cert, key} and an optional ca, all PEM', () => {
      expect(parseClientCertificate(JSON.stringify({ cert: pki.client.cert, key: pki.client.key }))).toEqual({ cert: pki.client.cert, key: pki.client.key });
      expect(parseClientCertificate(secretJson())).toEqual({ cert: pki.client.cert, key: pki.client.key, ca: pki.ca });
    });
    it('rejects non-JSON, a missing part, a non-PEM part and a non-PEM ca with a clear message', () => {
      expect(() => parseClientCertificate('-----BEGIN CERTIFICATE-----')).toThrow(/not JSON/);
      expect(() => parseClientCertificate(JSON.stringify({ cert: pki.client.cert }))).toThrow(/"key" is not a PEM block/);
      expect(() => parseClientCertificate(JSON.stringify({ cert: 'abc', key: pki.client.key }))).toThrow(/"cert" is not a PEM block/);
      expect(() => parseClientCertificate(JSON.stringify({ cert: pki.client.cert, key: pki.client.key, ca: 'x' }))).toThrow(/"ca" is not a PEM block/);
    });
  });

  describe('mtlsRequest', () => {
    it('presents the client certificate, sends method, headers and body, and returns status + text', async () => {
      seen.length = 0;
      const r = await mtlsRequest(new URL('/v1/organizations/spend_limits', origin), { method: 'POST', headers: { 'x-api-key': 'k1', 'content-type': 'application/json' }, body: '{"a":1}' }, agentFor({ ...pki.client, ca: pki.ca }));
      expect(r.status).toBe(200); expect(r.ok).toBe(true);
      expect(JSON.parse(await r.text())).toEqual({ data: [{ id: 'sl_1' }], has_more: false, echo: 'POST' });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/organizations/spend_limits', body: '{"a":1}', peerCn: 'claude-gateway-console' });
      expect(seen[0].headers['x-api-key']).toBe('k1');
    });
    it('a 404 comes back as status 404, ok false (callers map it to "disabled")', async () => {
      const r = await mtlsRequest(new URL('/v1/organizations/nope', origin), { headers: {} }, agentFor({ ...pki.client, ca: pki.ca }));
      expect(r.status).toBe(404); expect(r.ok).toBe(false);
      expect(JSON.parse(await r.text()).error.type).toBe('not_found_error');
    });
    it('is refused without a client certificate, and with one from another CA (a TypeError, like fetch)', async () => {
      seen.length = 0;
      await expect(mtlsRequest(new URL('/v1/organizations/spend_limits', origin), { headers: {} }, new https.Agent({ ca: pki.ca }))).rejects.toThrow(TypeError);
      await expect(mtlsRequest(new URL('/v1/organizations/spend_limits', origin), { headers: {} }, agentFor({ ...pki.stranger, ca: pki.ca }))).rejects.toThrow(TypeError);
      expect(seen).toHaveLength(0); // the handshake failed; no request reached the handler
    });
    it('gives up after timeoutMs', async () => {
      hang = true;
      try { await expect(mtlsRequest(new URL('/v1/organizations/spend_limits', origin), { headers: {}, timeoutMs: 300 }, agentFor({ ...pki.client, ca: pki.ca }))).rejects.toThrow(/timeout/); }
      finally { hang = false; }
    });
  });

  describe('adminGet / adminSend through the configured transport', () => {
    const SECRET = 'claude-gateway-admin-mtls-client';
    const harness = (secret: () => unknown) => installHarness({
      settings: { gatewayAdminUrl: origin, gatewayAdminMtlsSecret: SECRET },
      awsOverrides: { 'secrets.GetSecretValueCommand': (input) => {
        const id = (input as { SecretId: string }).SecretId;
        if (id === SECRET) return secret();
        if (id.endsWith('-admin-read-key')) return { SecretString: 'read-key-1' };
        if (id.endsWith('-admin-write-key')) return { SecretString: 'write-key-1' };
        throw new Error(`unexpected secret ${id}`);
      } },
    });
    it('reads and writes go to gatewayAdminUrl with the certificate and the right key; fetch is not used', async () => {
      const h = harness(() => ({ SecretString: secretJson() }));
      seen.length = 0;
      const got = await adminGet<{ data: unknown[] }>(h.aws as unknown as Aws, h.settings, '/v1/organizations/spend_limits', { limit: '5' });
      expect(got.data).toEqual([{ id: 'sl_1' }]);
      await adminSend(h.aws as unknown as Aws, h.settings, 'POST', '/v1/organizations/spend_limits', { amount: '100' });
      expect(seen.map((s) => [s.method, s.url, s.headers['x-api-key'], s.peerCn])).toEqual([
        ['GET', '/v1/organizations/spend_limits?limit=5', 'read-key-1', 'claude-gateway-console'],
        ['POST', '/v1/organizations/spend_limits', 'write-key-1', 'claude-gateway-console'],
      ]);
      expect(seen[1].body).toBe('{"amount":"100"}');
      // the harness's fetch stub throws on any gateway URL it doesn't know; it was never reached
    });
    it('a secret that is unreadable or not a certificate → AdminUnavailable no_cert, not cached, retried next call', async () => {
      let calls = 0;
      const h = harness(() => { calls++; if (calls === 1) throw new Error('AccessDeniedException'); if (calls === 2) return { SecretString: '{"cert":"nope"}' }; return { SecretString: secretJson() }; });
      const aws = h.aws as unknown as Aws;
      await expect(adminGet(aws, h.settings, '/v1/organizations/spend_limits')).rejects.toMatchObject({ reason: 'no_cert', message: expect.stringMatching(/claude-gateway-admin-mtls-client not usable: AccessDeniedException/) });
      await expect(adminGet(aws, h.settings, '/v1/organizations/spend_limits')).rejects.toMatchObject({ reason: 'no_cert', message: expect.stringMatching(/"cert" is not a PEM block/) });
      await expect(adminGet(aws, h.settings, '/v1/organizations/spend_limits')).resolves.toMatchObject({ has_more: false });
      expect(calls).toBe(3);
    });
    it('a refused handshake surfaces as reason network with the TLS error', async () => {
      const h = harness(() => ({ SecretString: JSON.stringify({ cert: pki.stranger.cert, key: pki.stranger.key, ca: pki.ca }) }));
      const err: AdminUnavailable = await adminGet(aws(h), h.settings, '/v1/organizations/spend_limits').then(() => { throw new Error('resolved'); }, (e: AdminUnavailable) => e);
      expect(err).toBeInstanceOf(AdminUnavailable);
      expect(err.reason).toBe('network');
      expect(err.message).toMatch(/Gateway unreachable from the Admin Center: request failed/);
    });
    it('without gatewayAdminMtlsSecret the call goes through fetch to gatewayPublicUrl (older gateways)', async () => {
      const urls: string[] = [];
      const h = installHarness({ fetch: { admin: (url) => { urls.push(url.toString()); return new Response(JSON.stringify({ data: [] }), { status: 200 }); } } });
      await adminGet(h.aws as unknown as Aws, h.settings, '/v1/organizations/spend_limits');
      expect(urls).toEqual([`${h.settings.gatewayPublicUrl.replace(/\/$/, '')}/v1/organizations/spend_limits`]);
    });
  });
});
