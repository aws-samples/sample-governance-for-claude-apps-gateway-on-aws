// Client for the gateway's admin API (spend limits). Reads use the READ key; cap changes (adminSend) use the
// WRITE key. Both come from Secrets Manager (<gatewayName>-admin-read-key / -admin-write-key). The write key can
// only change spend limits; the API serves adminSend to the console admin only (router: non-GET = admin).
// Transport: the gateway serves /v1/organizations/* on a mutual-TLS listener (gatewayAdminUrl, <publicUrl>:8443) and
// answers 403 on 443. With gatewayAdminMtlsSecret set, calls go through Node's TLS stack presenting the console's client
// certificate (<gatewayName>-admin-mtls-client, JSON {cert, key}); otherwise through fetch, which older gateways accept.
import * as https from 'node:https';
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import type { Aws } from './aws.js';
import type { Settings } from './env.js';
import { cached, invalidate, TTL } from './cache.js';

export interface SpendLimit { id: string; type: 'spend_limit'; scope: { type: 'organization' | 'rbac_group' | 'user'; rbac_group_id?: string; user_id?: string }; amount: string | null; period: 'daily' | 'weekly' | 'monthly'; created_at?: string; updated_at?: string }
/** Row of GET /v1/organizations/spend_limits/effective (verified against gateway 2.1.274). `amount` and
 *  `period_to_date_spend` are USD **cents** (spend carries 3 decimals). `source` is the scope the cap came from. */
export interface EffectiveRow {
  scope: { type: 'user'; user_id: string }; groups: string[];
  actor: { type: 'user_actor'; user_id: string; name: string | null; email_address: string | null; deleted: boolean };
  amount: string | null; currency: 'USD'; period: 'daily' | 'weekly' | 'monthly';
  source: { type: 'organization' | 'rbac_group' | 'user'; rbac_group_id?: string; user_id?: string } | null;
  spend_limit_id: string | null; period_to_date_spend: string;
}
/** Row of GET /v1/organizations/spend_limits/audit. Gateway 2.1.274 sends a string id, created_at and target_id;
 *  `at` / `target` are older shapes. The id is an opaque cursor (after_id): passed back as given, never as a number. */
export interface AuditRow { id: number | string; at?: string; created_at?: string; actor: string; action: string; target?: string | null; target_id?: string | null; before?: unknown; after?: unknown; reason?: string | null }

/**
 * A key from Secrets Manager, cached only when it was read. A failed read (expired AWS credentials, a
 * missing grant) is not cached: `cached` drops rejected entries, so the next request tries again instead of serving
 * "not readable" for TTL.long.
 */
async function secretKey(aws: Aws, cacheKey: string, secretId: string): Promise<string | null> {
  try {
    return await cached(cacheKey, TTL.long, async () => {
      const r = await aws.secrets.send(new GetSecretValueCommand({ SecretId: secretId }));
      if (!r.SecretString) throw new Error('empty secret');
      return r.SecretString;
    });
  } catch { return null; }
}
const readKey = (aws: Aws, s: Settings) => secretKey(aws, 'admin:readkey', `${s.gatewayName}-admin-read-key`);

export class AdminUnavailable extends Error { constructor(public reason: 'no_key' | 'no_cert' | 'network' | 'denied' | 'disabled' | 'error', msg: string, public status?: number) { super(msg); } }

/* ---------- transport ---------- */

/** The console's client certificate for the admin listener, as stored in Secrets Manager. */
export interface ClientCertificate { cert: string; key: string; ca?: string }
const PEM = /-----BEGIN [A-Z ]+-----[\s\S]+-----END [A-Z ]+-----\s*$/;
/** Parse the secret's JSON and check each part is PEM, so a mis-seeded secret fails here with a clear message. */
export function parseClientCertificate(json: string): ClientCertificate {
  let v: Partial<Record<keyof ClientCertificate, unknown>>;
  try { v = JSON.parse(json); } catch { throw new Error('not JSON'); }
  for (const k of ['cert', 'key'] as const) if (typeof v[k] !== 'string' || !PEM.test(v[k] as string)) throw new Error(`"${k}" is not a PEM block`);
  if (v.ca !== undefined && (typeof v.ca !== 'string' || !PEM.test(v.ca))) throw new Error('"ca" is not a PEM block');
  return { cert: v.cert as string, key: v.key as string, ...(v.ca ? { ca: v.ca as string } : {}) };
}

/** What a call returns, whichever transport carried it (a fetch Response satisfies this). */
export interface Reply { status: number; ok: boolean; text(): Promise<string> }
export interface CallInit { method?: 'GET' | 'POST' | 'DELETE'; headers: Record<string, string>; body?: string; timeoutMs?: number }

/**
 * One HTTPS request presenting a client certificate (fetch/undici can't take one per call without a dispatcher). The
 * agent keeps connections alive across calls, so the TLS handshake with the certificate happens once per container.
 * Connection and TLS failures throw like fetch does (a TypeError), so callers map them to 'network' the same way.
 */
export function mtlsRequest(url: URL, init: CallInit, agent: https.Agent): Promise<Reply> {
  return new Promise<Reply>((resolve, reject) => {
    const req = https.request(url, { method: init.method ?? 'GET', headers: init.headers, agent }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', (e) => reject(new TypeError(`response failed: ${e.message}`)));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode ?? 0;
        resolve({ status, ok: status >= 200 && status < 300, text: async () => text });
      });
    });
    req.setTimeout(init.timeoutMs ?? 8000, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => reject(new TypeError(`request failed: ${e.message}`)));
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

/** An https.Agent carrying the certificate; `ca` (if any) replaces the system roots, for a local gateway's self-signed cert. */
export const agentFor = (c: ClientCertificate) => new https.Agent({ cert: c.cert, key: c.key, ...(c.ca ? { ca: c.ca } : {}), keepAlive: true, maxSockets: 8 });

/**
 * The agent for the deployed gateway, built from the secret once per container (TTL.long, like the keys; a failed read
 * is retried next call). null when the console isn't configured for mutual TLS (gatewayAdminMtlsSecret unset).
 * @throws AdminUnavailable('no_cert') when it is configured but the secret can't be read or isn't a certificate.
 */
async function mtlsAgent(aws: Aws, s: Settings): Promise<https.Agent | null> {
  const id = s.gatewayAdminMtlsSecret;
  if (!id) return null;
  try {
    return await cached('admin:mtls', TTL.long, async () => {
      const r = await aws.secrets.send(new GetSecretValueCommand({ SecretId: id }));
      if (!r.SecretString) throw new Error('empty secret');
      return agentFor(parseClientCertificate(r.SecretString));
    });
  } catch (e) { throw new AdminUnavailable('no_cert', `Client certificate ${id} not usable: ${(e as Error).message}`); }
}

/** The admin API call: mutual TLS when configured, fetch otherwise. Network failures become AdminUnavailable('network'). */
async function call(aws: Aws, s: Settings, url: URL, init: CallInit): Promise<Reply> {
  const agent = await mtlsAgent(aws, s);
  try {
    if (agent) return await mtlsRequest(url, init, agent);
    return await fetch(url, { method: init.method, headers: init.headers, body: init.body, signal: AbortSignal.timeout(init.timeoutMs ?? 8000) });
  } catch (e) { throw new AdminUnavailable('network', `Gateway unreachable from the Admin Center: ${(e as Error).message}`); }
}
const adminUrl = (s: Settings, path: string) => new URL(path, s.gatewayAdminUrl ?? s.gatewayPublicUrl);

/* ---------- calls ---------- */

export async function adminGet<T>(aws: Aws, s: Settings, path: string, params: Record<string, string | string[] | undefined> = {}): Promise<T> {
  const key = await readKey(aws, s);
  if (!key) throw new AdminUnavailable('no_key', `Secret ${s.gatewayName}-admin-read-key not readable`);
  const u = adminUrl(s, path);
  for (const [k, v] of Object.entries(params)) { if (v === undefined) continue; if (Array.isArray(v)) v.forEach((x) => u.searchParams.append(k, x)); else u.searchParams.set(k, v); }
  const r = await call(aws, s, u, { headers: { 'x-api-key': key } });
  const text = await r.text();
  // A refused key may have been rotated: read it again next time.
  if (r.status === 401 || r.status === 403) { invalidate('admin:readkey'); throw new AdminUnavailable('denied', `Gateway refused the admin read key (${r.status}): ${text.slice(0, 200)}`, r.status); }
  if (r.status === 404) throw new AdminUnavailable('disabled', 'Admin API not mounted on the gateway (admin: block disabled or routes missing)', 404);
  if (!r.ok) throw new AdminUnavailable('error', `Admin API ${r.status}: ${text.slice(0, 200)}`, r.status);
  return JSON.parse(text) as T;
}

export const cents = (v: string | null | undefined) => (v == null ? null : Number(v) / 100);

const writeKey = (aws: Aws, s: Settings) => secretKey(aws, 'admin:writekey', `${s.gatewayName}-admin-write-key`);
/** POST / DELETE on the admin API with the write key. Throws AdminUnavailable with the gateway's own message. */
export async function adminSend<T>(aws: Aws, s: Settings, method: 'POST' | 'DELETE', path: string, body?: unknown): Promise<T> {
  const key = await writeKey(aws, s);
  if (!key) throw new AdminUnavailable('no_key', `Secret ${s.gatewayName}-admin-write-key not readable`);
  const r = await call(aws, s, adminUrl(s, path), {
    method, headers: { 'x-api-key': key, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  const message = (() => { try { return (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text.slice(0, 200); } catch { return text.slice(0, 200); } })();
  if (r.status === 401 || r.status === 403) { invalidate('admin:writekey'); throw new AdminUnavailable('denied', `Gateway refused the admin write key (${r.status}): ${message}`, r.status); }
  if (!r.ok) throw new AdminUnavailable('error', message || `Admin API ${r.status}`, r.status);
  return (text ? JSON.parse(text) : {}) as T;
}
