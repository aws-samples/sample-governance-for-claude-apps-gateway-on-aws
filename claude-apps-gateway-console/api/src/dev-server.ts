// Local development server: same routes as the Lambda, AWS profile credentials, no auth
// (binds to 127.0.0.1 only). Loads ../.env if present.
//
// CONSOLE_EDIT_MODE=local turns on drafts and local publish: writes go to files on this machine only
// (<console>/.local, the gateway's cdk/gateway.yaml and gateway.yaml.template). Nothing is written to AWS.
// CONSOLE_EDIT_MODE=managed keeps drafts in the config bucket (console/drafts/*) and publishes a new S3 version
// of gateway.yaml; GATEWAY_CONFIG_FILE is then only used to import the running config.
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatch } from './router.js';
import { enableLocalEdits, enableManagedEdits, parseQuery } from './core/http.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const consoleRoot = path.resolve(here, '../..');
const envFile = path.resolve(consoleRoot, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (m && !(m[1] in process.env) && m[2] !== '') process.env[m[1]] = m[2];
  }
}
const abs = (k: string) => { const v = process.env[k]; if (v && !path.isAbsolute(v)) process.env[k] = path.resolve(consoleRoot, v); };
abs('GATEWAY_CONFIG_FILE'); abs('GATEWAY_TEMPLATE_FILE'); abs('CONSOLE_LOCAL_DIR');

const managed = process.env.CONSOLE_EDIT_MODE === 'managed';
const editing = process.env.CONSOLE_EDIT_MODE === 'local' || managed;
if (managed) {
  if (!process.env.CONFIG_S3_URI) { console.error('[console-api] CONSOLE_EDIT_MODE=managed needs CONFIG_S3_URI'); process.exit(1); }
  enableManagedEdits();
} else if (editing) {
  enableLocalEdits();
  process.env.CONSOLE_LOCAL_DIR ??= path.join(consoleRoot, '.local');
  if (!process.env.GATEWAY_TEMPLATE_FILE && process.env.GATEWAY_CONFIG_FILE) {
    const t = path.join(path.dirname(process.env.GATEWAY_CONFIG_FILE), 'gateway.yaml.template');
    if (existsSync(t)) process.env.GATEWAY_TEMPLATE_FILE = t;
  }
}

const MAX_BODY = 1_000_000;
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => { size += c.length; if (size > MAX_BODY) { reject(new Error('body_too_large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const PORT = Number(process.env.PORT ?? 8787);
// No sign-in locally. DEV_ROLE=viewer (or none) previews the console as a viewer (or an app-only user).
const DEV_ROLE = process.env.DEV_ROLE ?? 'admin';
const devGroups = DEV_ROLE === 'viewer' ? [process.env.COGNITO_VIEWER_GROUP ?? 'console-viewers'] : DEV_ROLE === 'none' ? [] : [process.env.COGNITO_ADMIN_GROUP ?? 'console-admins'];
const devEmail = DEV_ROLE === 'admin' && process.env.CONSOLE_ADMIN_EMAIL ? process.env.CONSOLE_ADMIN_EMAIL : `${DEV_ROLE}@localhost`;
const devClaims = { email: devEmail, 'cognito:username': `dev-${DEV_ROLE}`, 'cognito:groups': devGroups };
http.createServer(async (req, res) => {
  const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!url.pathname.startsWith('/api/')) { res.writeHead(404).end(); return; }
  const method = req.method ?? 'GET';
  const query = parseQuery(url.search.slice(1));
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
  let body: unknown;
  if (method !== 'GET' && editing) {
    // A browser only sends this custom header after a CORS preflight, which this server never approves,
    // so another site open in the same browser can't post to the local API.
    if (!headers['x-console-session']) { send(403, { error: 'missing_session', message: 'Writes need the X-Console-Session header.' }); return; }
    try {
      const text = await readBody(req);
      if (text) {
        if (!/^application\/json\b/.test(headers['content-type'] ?? '')) { send(415, { error: 'unsupported_media_type', message: 'Send JSON.' }); return; }
        body = JSON.parse(text);
      }
    } catch (e) { send(400, { error: 'bad_request', message: (e as Error).message }); return; }
  }
  const out = await dispatch({
    method, path: url.pathname.slice(4), query, headers, body,
    viewerIp: process.env.DEV_VIEWER_IP ?? null, claims: devClaims,
  });
  send(out.status, out.body, out.headers);
}).listen(PORT, '127.0.0.1', () => console.log(
  `[console-api] ${managed ? 'MANAGED EDIT MODE' : editing ? 'LOCAL EDIT MODE' : 'read-only'} dev server as ${DEV_ROLE} on http://127.0.0.1:${PORT}/api  profile=${process.env.AWS_PROFILE ?? '(default chain)'}` +
  (managed ? `\n  drafts: ${process.env.CONFIG_S3_URI?.replace(/[^/]+$/, '')}console/drafts/\n  publishes to: ${process.env.CONFIG_S3_URI} (new S3 version)` : '') +
  (editing && !managed ? `\n  drafts: ${process.env.CONSOLE_LOCAL_DIR}\n  publishes to: ${process.env.GATEWAY_CONFIG_FILE ?? '(no GATEWAY_CONFIG_FILE)'}${process.env.GATEWAY_TEMPLATE_FILE ? ` + ${process.env.GATEWAY_TEMPLATE_FILE}` : ''}` : ''),
));
