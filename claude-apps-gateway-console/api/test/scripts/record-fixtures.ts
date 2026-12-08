// Records the L1 fixtures from the REAL AWS account / gateway, in-process (no dev server needed, but the
// same ../.env + AWS credentials the dev server uses). Run once: `npm run fixtures:record`.
//
// Output (api/test/fixtures):
//   responses/<slug>.json   dispatch() body per route; _meta.json      shapes.json  { slug: keyPaths }
//   aws/<client>.json       SDK command → output                           aws/insights.json  { queryString: rows }
//   fetch.json              normalised URL → { status, body }              gateway.yaml  copy of GATEWAY_CONFIG_FILE
//
// It wraps every `Aws` client getter on the prototype (test-side only, no src edit needed) and globalThis.fetch.
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

// ---- .env (same 6-line loader as src/dev-server.ts) ----
const envFile = path.join(repoRoot, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*(?:#.*)?$/.exec(line);
    if (m && !(m[1] in process.env) && m[2] !== '') process.env[m[1]] = m[2];
  }
}
if (process.env.GATEWAY_CONFIG_FILE && !path.isAbsolute(process.env.GATEWAY_CONFIG_FILE)) {
  process.env.GATEWAY_CONFIG_FILE = path.resolve(repoRoot, process.env.GATEWAY_CONFIG_FILE);
}

const { Aws } = await import('../../src/core/aws.js');
const { loadSettings } = await import('../../src/core/env.js');
const { routes, dispatch } = await import('../../src/router.js');
const { __clearCacheForTests } = await import('../../src/core/cache.js');
const { keyPaths, stripVolatile } = await import('../harness/shape.js');
const fx = await import('../harness/fixtures.js');
const { sanitizeFixtureSet } = await import('../harness/sanitizeSet.js');
const { ownFrom, pruneAnswer } = await import('../harness/prune.js');
const { DescribeStacksCommand } = await import('@aws-sdk/client-cloudformation');
const { DescribeLoadBalancersCommand } = await import('@aws-sdk/client-elastic-load-balancing-v2');
type Row = Record<string, string>;

const settings = loadSettings();

// ---- recording stores ----
const awsRec: Record<string, Record<string, unknown>> = {};
const insightsRec: Record<string, Row[]> = {};
const fetchRec: Record<string, { status: number; body: string }> = {};
const pendingQueries = new Map<string, string>(); // queryId → queryString

function record(client: string, commandName: string, input: unknown, output: unknown) {
  const store = (awsRec[client] ??= {});
  const key = fx.awsKey(commandName, input);
  if (!(key in store)) store[key] = output;
}

function rowsOf(results: Array<Array<{ field?: string; value?: string }>> | undefined): Row[] {
  return (results ?? []).map((fields) => Object.fromEntries(fields.filter((f) => f.field && f.field !== '@ptr').map((f) => [f.field!, f.value ?? ''])));
}

type Cmd = { constructor: { name: string }; input: unknown };
type Client = { send: (cmd: unknown) => Promise<unknown> };

// What belongs to the gateway (harness/prune.ts), read before any route runs: every answer is pruned before a route
// sees it, so a recording in a shared account keeps nothing about the account's other projects.
let own: ReturnType<typeof ownFrom> | undefined;
const realGetters: Partial<Record<string, () => unknown>> = {};

const CLIENTS = ['acm', 'bedrock', 'bedrockRuntime', 'budgets', 'cfn', 'cw', 'logs', 'cognito', 'ce', 'ec2', 'ecr', 'ecs', 'elb', 'iam', 'rds', 'route53', 'secrets', 'quotas', 's3'] as const;
for (const name of CLIENTS) {
  const desc = Object.getOwnPropertyDescriptor(Aws.prototype, name);
  if (!desc?.get) throw new Error(`Aws has no getter ${name}`);
  const realGet = desc.get;
  realGetters[name] = realGet;
  Object.defineProperty(Aws.prototype, name, {
    configurable: true,
    get() {
      const real = realGet.call(this) as Client;
      const wrapped: Client = {
        send: async (cmdU: unknown) => {
          const cmd = cmdU as Cmd;
          const cname = cmd.constructor.name;
          let out: unknown;
          try { out = await real.send(cmdU); }
          catch (e) {
            const err = e as Error;
            if (!(name === 'logs' && (cname === 'StartQueryCommand' || cname === 'GetQueryResultsCommand'))) record(name, cname, cmd.input, { __error: { name: err.name, message: err.message } });
            throw e;
          }
          if (own) out = pruneAnswer(name, cname, out, own);
          if (name === 'logs' && cname === 'StartQueryCommand') {
            const o = out as { queryId?: string };
            if (o.queryId) pendingQueries.set(o.queryId, (cmd.input as { queryString: string }).queryString);
            return out;
          }
          if (name === 'logs' && cname === 'GetQueryResultsCommand') {
            const o = out as { status?: string; results?: Array<Array<{ field?: string; value?: string }>> };
            if (o.status === 'Complete') {
              const q = pendingQueries.get((cmd.input as { queryId: string }).queryId);
              if (q && !(q in insightsRec)) insightsRec[q] = rowsOf(o.results);
            }
            return out;
          }
          if (name === 's3' && cname === 'GetObjectCommand') {
            const o = out as { Body?: { transformToString: (enc?: string) => Promise<string> } };
            const body = (await o.Body?.transformToString('utf-8')) ?? '';
            record(name, cname, cmd.input, { body });
            return { ...(out as object), Body: { transformToString: async () => body } };
          }
          if (name === 'secrets' && cname === 'GetSecretValueCommand') {
            // The admin read key is the one secret value the console reads; never persist it. The fake fetch does not check it.
            const o = out as { SecretString?: string; SecretBinary?: unknown };
            record(name, cname, cmd.input, fx.toRecordable({ ...o, SecretString: o.SecretString === undefined ? undefined : 'redacted-test-key', SecretBinary: undefined }));
            return out;
          }
          record(name, cname, cmd.input, fx.toRecordable(out));
          return out;
        },
      };
      return wrapped;
    },
  });
}

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const r = await realFetch(input, init);
  const text = await r.text();
  const key = fx.normaliseUrl(url);
  if (!(key in fetchRec)) fetchRec[key] = { status: r.status, body: text };
  return new Response(text, { status: r.status, headers: { 'content-type': r.headers.get('content-type') ?? 'application/json' } });
}) as typeof fetch;

{
  const direct = new Aws(settings);
  const realOf = (n: string) => realGetters[n]!.call(direct) as Client;
  const stacks = (await realOf('cfn').send(new DescribeStacksCommand({ StackName: settings.gatewayStackName }))) as { Stacks?: Array<Record<string, unknown>> };
  const lbs = (await realOf('elb').send(new DescribeLoadBalancersCommand({}))) as { LoadBalancers?: Array<Record<string, unknown>> };
  const gatewayYaml = settings.configFile && existsSync(settings.configFile) ? readFileSync(settings.configFile, 'utf8') : '';
  own = ownFrom({ stack: stacks.Stacks?.[0], loadBalancers: lbs.LoadBalancers, gatewayName: settings.gatewayName, gatewayYaml });
  if (!own.albDns.size) console.warn('[record] the gateway stack has no load balancer output; account-wide answers are kept whole');
}

// ---- drive every route ----
const RANGE = '7d';
const claims = { email: 'recorder@localhost', 'cognito:groups': [settings.cognitoAdminGroup] };
async function get(p: string, query: Record<string, string> = {}) {
  return dispatch({ method: 'GET', path: p, query, headers: {}, viewerIp: process.env.DEV_VIEWER_IP ?? null, claims });
}

const slugOf = (routePath: string) => routePath.replace(/^\//, '').replace(/:/g, '').replace(/\//g, '_');

const t0 = Date.now();
console.log('[record] discovering params…');
const hist = (await get('/config/history')).body as { entries: Array<{ versionId: string }> };
const recent = (await get('/logs/recent', { minutes: '600', limit: '50' })).body as Array<{ request_id?: string }>;
// The person whose detail routes are recorded: FIXTURE_SUB, else the most active person in the directory.
const people = ((await get('/users')).body as { users?: Array<{ sub?: string; activity?: { requests?: number } }> }).users ?? [];
const busiest = [...people].sort((a, b) => (b.activity?.requests ?? 0) - (a.activity?.requests ?? 0))[0]?.sub;
const params: Record<string, string> = {
  sub: process.env.FIXTURE_SUB ?? busiest ?? '',
  i: '0',
  id: 'claude-opus-5-5',
  versionId: hist.entries[0]?.versionId ?? '',
  requestId: recent.find((e) => e.request_id)?.request_id ?? '',
  a: hist.entries[0]?.versionId ?? '',
  b: hist.entries[1]?.versionId ?? hist.entries[0]?.versionId ?? '',
};
for (const [k, v] of Object.entries(params)) if (!v) throw new Error(`Could not discover param ${k}`);

// Reconstruct the declared path from the compiled pattern: ^\/a\/([^/]+)\/b\/?$ → /a/:k/b
function routePathOf(r: { pattern: RegExp; keys: string[] }): string {
  let src = r.pattern.source.replace(/\\\//g, '/').replace(/^\^/, '').replace(/\/\?\$$/, '');
  let i = 0;
  src = src.replace(/\(\[\^\/\]\+\)/g, () => `:${r.keys[i++]}`);
  return src;
}

mkdirSync(fx.RESPONSES_DIR, { recursive: true });
mkdirSync(fx.AWS_DIR, { recursive: true });
for (const f of ['shapes.json', 'fetch.json']) rmSync(path.join(fx.FIXTURES_DIR, f), { force: true });

const shapes: Record<string, string[]> = {};
const statuses: Record<string, number> = {};
const sha256s: Record<string, string> = {};
const requests: Record<string, { path: string; query: Record<string, string> }> = {};

// One route per registered pattern, plus query variants that exercise code paths the default query misses.
const targets: Array<{ slug: string; path: string; query: Record<string, string> }> = routes.map((r) => {
  const declared = routePathOf(r);
  const p = declared.replace(/:([A-Za-z_]+)/g, (_, k: string) => { const v = params[k]; if (v === undefined) throw new Error(`no param for :${k}`); return encodeURIComponent(v); });
  const query: Record<string, string> = { range: RANGE };
  if (declared === '/config/diff') { query.a = params.a; query.b = params.b; }
  return { slug: slugOf(declared), path: p, query };
});
targets.push({ slug: 'logs_query_filtered', path: '/logs/query', query: { range: RANGE, evt: 'inference', status: 'error', model: params.id } });

// Everything is written at the end, sanitized as one set (harness/sanitizeSet.ts): no account id, person, pool,
// client id, hostname or public IP from the recording account reaches the fixture files.
const out = new Map<string, string>();
const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';
for (const { slug, path: p, query } of targets) {
  // Cold cache per route, like the tests: every route's recording is self-contained and `queries[]`
  // lists everything the route issues rather than what an earlier route happened to leave cached.
  __clearCacheForTests();
  const started = Date.now();
  const res = await get(p, query);
  statuses[slug] = res.status;
  requests[slug] = { path: p, query };
  shapes[slug] = keyPaths(res.body);
  // Written as sha256:<hex>, the usual digest form; a bare 64-hex value next to a key such as access-lists reads as a
  // credential to secret scanners.
  sha256s[slug] = 'sha256:' + createHash('sha256').update(JSON.stringify(stripVolatile(res.body))).digest('hex');
  out.set(path.join(fx.RESPONSES_DIR, `${slug}.json`), json(res.body));
  console.log(`[record] ${res.status} ${p.padEnd(42)} ${slug.padEnd(34)} ${Date.now() - started}ms`);
}

// ---- write fixtures ----
for (const [client, store] of Object.entries(awsRec)) out.set(path.join(fx.AWS_DIR, `${client}.json`), json(store));
out.set(path.join(fx.AWS_DIR, 'insights.json'), json(insightsRec));
out.set(path.join(fx.FIXTURES_DIR, 'fetch.json'), json(fetchRec));
out.set(path.join(fx.FIXTURES_DIR, 'shapes.json'), json(shapes));
const { profile: _profile, ...settingsUsed } = settings;
void _profile;
const meta = { recordedAt: new Date().toISOString(), now: t0, params, settingsUsed, statuses, sha256: sha256s, requests };
out.set(path.join(fx.FIXTURES_DIR, '_meta.json'), json(meta));
if (settings.configFile && existsSync(settings.configFile)) out.set(path.join(fx.FIXTURES_DIR, 'gateway.yaml'), readFileSync(settings.configFile, 'utf8'));
else console.warn('[record] GATEWAY_CONFIG_FILE not set/found; gateway.yaml fixture not copied');
const clean = new Map([...out, ...sanitizeFixtureSet(out, fx.FIXTURES_DIR)]);
for (const [p, text] of clean) writeFileSync(p, text);
console.log('[record] sanitized; run `npm run fixtures:sanitize` after changing a test that names a recorded value');

const non200 = Object.entries(statuses).filter(([, s]) => s !== 200);
console.log(`[record] ${Object.keys(shapes).length} routes, ${Object.keys(insightsRec).length} insights queries, ${Object.values(awsRec).reduce((a, s) => a + Object.keys(s).length, 0)} sdk outputs, ${Object.keys(fetchRec).length} fetches in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
if (non200.length) { console.error('[record] non-200 responses:', non200); process.exitCode = 1; }
