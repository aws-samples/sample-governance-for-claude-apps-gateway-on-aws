// Gateway check: boot a candidate gateway.yaml on the real gateway binary before it's published.
//
// The gateway has no validate mode (`claude gateway --help` lists only --config); it validates the whole config
// when it starts. Verified on 2.1.274: top-level schema errors fail before `config.load`, but policy cli/desktop
// blocks are only validated after Postgres connects and migrates. So the check runs the binary from the RUNNING
// image against a throwaway Postgres, with dummy values for every env name the running task definition declares.
//
//   passed:   still running a moment after the policies validated ("managed settings: …"); a config without a
//             `managed:` block, still running at the time limit
//   rejected: the gateway exited with its own error (mapped to a setting when it names one)
//   error:    the check couldn't run (Docker, image, Postgres) — says why; or a config WITH policies was still
//             starting at the time limit, so they were never validated
//
// Laptop: Docker, synchronously. Deployed console: the same steps run in the console's CodeBuild project (build/build.sh
// MODE=check, see core/builds.ts), so a check starts as 'running' and its result is read back from the build.
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm, cp, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DescribeServicesCommand, DescribeTaskDefinitionCommand } from '@aws-sdk/client-ecs';
import { GetAuthorizationTokenCommand } from '@aws-sdk/client-ecr';
import { getCtx } from './ctx.js';
import { cached, TTL } from './cache.js';
import { sha256 } from './config.js';

export interface CheckIssue {
  /** Config path the gateway named, e.g. managed.policies[0].desktop.notARealKey */
  path: string;
  policyIndex: number | null;
  block: 'cli' | 'desktop' | null;
  /** The setting key inside the block (or the top-level key), when the gateway named one. */
  key: string | null;
  message: string;
}
export interface CheckResult {
  /** running: started in the console's CodeBuild project (deployed console); GET the check again for the result. */
  status: 'passed' | 'rejected' | 'error' | 'running';
  sha: string;
  image: string | null;
  gatewayVersion: string | null;
  ms: number;
  at: string;
  /** The gateway's own error (rejected) or why the check couldn't run (error). */
  message: string | null;
  issues: CheckIssue[];
  /** The gateway's boot warnings about this file. A pass can carry them: 2.1.309 boots with a warning on a Desktop
   *  key it doesn't know (and sends it to Claude Desktop as written), where 2.1.274 refused the file. Absent on
   *  results recorded before this field existed. */
  warnings?: CheckIssue[];
  /** Last gateway log lines, for the details view. Secrets in this run are dummies. */
  log: string[];
}
export interface CheckTarget { image: string; env: Record<string, string> }
export interface RunOutput { exited: boolean; logs: string; ms: number }
export type Runner = (input: { config: string; target: CheckTarget }) => Promise<RunOutput>;

const PASS_LINE = /managed settings:/;
/** The config has a top-level `managed:` block (policies the gateway validates once its store is up). */
export const hasPolicies = (config: string) => /^managed:/m.test(config);
const STORE_FAIL = /could not connect to Postgres/;

/** Pure: turn a finished run into a result. Exported for tests against real gateway output. */
export function parseOutcome(run: RunOutput, opts: { policies?: boolean } = {}): Pick<CheckResult, 'status' | 'message' | 'issues' | 'warnings' | 'log'> {
  const lines = run.logs.split('\n').map((l) => l.replace(/\s+$/, '')).filter(Boolean);
  const log = lines.slice(-40);
  if (!run.exited) {
    // Policies are validated only after the store connects; without the line saying so, they weren't checked.
    if (opts.policies && !lines.some((l) => PASS_LINE.test(l))) {
      return { status: 'error', message: 'The gateway was still starting at the time limit and hadn\'t validated the policies yet, so the result is unknown. Run the check again.', issues: [], warnings: [], log };
    }
    return { status: 'passed', message: null, issues: [], warnings: warningsFrom(lines), log };
  }
  const at = lines.findIndex((l) => l.startsWith('claude gateway:'));
  const tail = at >= 0 ? lines.slice(at) : lines.slice(-6);
  const text = tail.join('\n').replace(/^claude gateway:\s*/, '');
  if (STORE_FAIL.test(text)) return { status: 'error', message: 'The check\'s own database didn\'t start in time. Run it again.', issues: [], warnings: [], log };
  return { status: 'rejected', message: text.trim() || 'The gateway stopped without an error message.', issues: issuesFrom(text), warnings: warningsFrom(lines), log };
}

// "[gateway] <ts> warn <text>" (the timestamp is missing on some lines). A warning about one setting reads
// "managed.policies[1].desktop: notARealSetting: unknown to the apps gateway's bundled Claude Desktop schema (it may be
// newer). Sent to Claude Desktop as written." (2.1.309); others are about the whole file.
const WARN_LINE = /^\[gateway\] (?:\S+ )?warn (.+)$/;
const SETTING_WARN = /^managed\.policies\[(\d+)\]\.(cli|desktop): ([A-Za-z0-9_.]+): (.+)$/;

/** Pure: the gateway's boot warnings about the file, mapped to a setting when it names one. The check's own database
 *  retries aren't about the file and are left out. */
export function warningsFrom(lines: string[]): CheckIssue[] {
  const out: CheckIssue[] = [];
  for (const l of lines) {
    const m = WARN_LINE.exec(l.trim());
    if (!m || STORE_FAIL.test(m[1])) continue;
    const s = SETTING_WARN.exec(m[1].trim());
    out.push(s ? { path: `managed.policies[${s[1]}].${s[2]}.${s[3]}`, policyIndex: Number(s[1]), block: s[2] as 'cli' | 'desktop', key: s[3], message: s[4] }
      : { path: '', policyIndex: null, block: null, key: null, message: m[1].trim() });
  }
  return out;
}

/** Map the gateway's error text to settings. Covers the two shapes 2.1.274 prints. */
export function issuesFrom(text: string): CheckIssue[] {
  const out: CheckIssue[] = [];
  // 1. Policy blocks:  managed.policies[0].desktop invalid:\n  key: message   |   Managed config "key" is not a valid boolean
  const block = /managed\.policies\[(\d+)\]\.(cli|desktop) invalid:\s*\n([\s\S]*?)(?=\n\S|$)/g;
  for (const m of text.matchAll(block)) {
    const policyIndex = Number(m[1]), b = m[2] as 'cli' | 'desktop';
    for (const raw of m[3].split('\n').map((l) => l.trim()).filter(Boolean)) {
      const named = /^([A-Za-z0-9_.]+):\s*(.*)$/.exec(raw);
      const quoted = /"([A-Za-z0-9_.]+)"/.exec(raw);
      const key = named?.[1] ?? quoted?.[1] ?? null;
      out.push({ path: `managed.policies[${policyIndex}].${b}${key ? `.${key}` : ''}`, policyIndex, block: b, key, message: named ? named[2] : raw });
    }
  }
  if (out.length) return out;
  // 2. Top-level schema (zod JSON): [{ code: 'unrecognized_keys', keys: [...], path: [...], message }]
  const json = text.indexOf('[');
  if (json >= 0) {
    try {
      const arr = JSON.parse(text.slice(json, text.lastIndexOf(']') + 1)) as Array<{ code?: string; keys?: string[]; path?: (string | number)[]; message?: string }>;
      for (const e of arr) {
        const base = (e.path ?? []).map((p) => (typeof p === 'number' ? `[${p}]` : p)).join('.').replace(/\.\[/g, '[');
        const pi = /^managed\.policies\[(\d+)\]\.(cli|desktop)/.exec(base);
        for (const k of e.keys?.length ? e.keys : [null]) {
          out.push({ path: [base, k].filter(Boolean).join('.'), policyIndex: pi ? Number(pi[1]) : null, block: pi ? (pi[2] as 'cli' | 'desktop') : null, key: k ?? (e.path?.at(-1) as string | undefined) ?? null, message: e.message ?? e.code ?? 'invalid' });
        }
      }
    } catch { /* not JSON */ }
  }
  return out;
}

/* ---------- the running image and its env names ---------- */

let targetOverride: (() => Promise<CheckTarget>) | null = null;
let runnerOverride: Runner | null = null;
/** Tests: replace the AWS lookup and Docker with fakes. */
export function __setGatewayCheckForTests(o: { target?: () => Promise<CheckTarget>; runner?: Runner } | null) {
  targetOverride = o?.target ?? null; runnerOverride = o?.runner ?? null; cache.clear();
}

const SECRET_DUMMY = 'x'.repeat(40);
/**
 * Gateway versions: `running` from the running image's tag (`<version>-<sha12>`), `build` the console's pin
 * (GATEWAY_VERSION) that the next Build installs. Either falls back to the other. Cached briefly; a failed ECS lookup
 * (no service, no credentials) yields the pin for both.
 */
export async function gatewayVersions(): Promise<{ running: string | null; build: string | null }> {
  const { s } = getCtx();
  const pin = s.gatewayVersion ?? null;
  const running = await cached('gw:running-version', TTL.short, async () => {
    try { return versionOf((await runningTarget()).image); } catch { return null; }
  });
  return { running: running ?? pin, build: pin ?? running };
}
/** The image the gateway service runs now, and every env name its task definition gives the container. */
export async function runningTarget(): Promise<CheckTarget> {
  if (targetOverride) return targetOverride();
  const { aws, s } = getCtx();
  const svc = (await aws.ecs.send(new DescribeServicesCommand({ cluster: s.gatewayName, services: [s.gatewayName] }))).services?.[0];
  if (!svc?.taskDefinition) throw new Error(`ECS service ${s.gatewayName} not found`);
  const td = (await aws.ecs.send(new DescribeTaskDefinitionCommand({ taskDefinition: svc.taskDefinition }))).taskDefinition;
  const c = td?.containerDefinitions?.find((x) => x.name === 'web') ?? td?.containerDefinitions?.[0];
  if (!c?.image) throw new Error('The running task definition has no gateway image');
  const env: Record<string, string> = {};
  for (const e of c.environment ?? []) if (e.name) env[e.name] = e.value ?? '';
  for (const e of c.secrets ?? []) if (e.name) env[e.name] = SECRET_DUMMY; // names only; values are dummies
  env.DB_HOST = PG; env.DB_USER = 'x'; env.DB_PASSWORD = 'x';
  return { image: c.image, env };
}

/* ---------- Docker runner (laptop) ---------- */

const NET = 'console-gwcheck', PG = 'console-gwcheck-pg';
const DOCKER = [process.env.DOCKER_BIN, path.join(os.homedir(), '.docker/bin/docker'), '/usr/local/bin/docker', '/opt/homebrew/bin/docker'].find((p) => p && existsSync(p)) ?? 'docker';
let dockerConfig: string | null = null;
/** Docker Desktop's credential store can hang when called from a non-interactive shell; use a private config dir. */
export async function dockerEnv() {
  if (!dockerConfig) {
    dockerConfig = await mkdtemp(path.join(os.tmpdir(), 'console-gwcheck-docker-'));
    const ctx = path.join(os.homedir(), '.docker/contexts');
    if (existsSync(ctx)) await cp(ctx, path.join(dockerConfig, 'contexts'), { recursive: true });
    await writeFile(path.join(dockerConfig, 'config.json'), JSON.stringify({ currentContext: 'desktop-linux', cliPluginsExtraDirs: [path.join(os.homedir(), '.docker/cli-plugins')] }));
  }
  return { ...process.env, DOCKER_CONFIG: dockerConfig, PATH: `${path.dirname(DOCKER)}:${process.env.PATH ?? ''}` };
}
function docker(args: string[], opts: { input?: string; timeoutMs?: number } = {}): Promise<{ code: number; out: string }> {
  return dockerEnv().then((env) => new Promise((resolve) => {
    const p = execFile(DOCKER, args, { env, timeout: opts.timeoutMs ?? 120_000, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0, out: `${stdout}${stderr}` });
    });
    if (opts.input !== undefined) { p.stdin?.write(opts.input); p.stdin?.end(); }
  }));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ensureImage(image: string) {
  if ((await docker(['image', 'inspect', image], { timeoutMs: 20_000 })).code === 0) return;
  const registry = image.split('/')[0];
  if (/\.dkr\.ecr\./.test(registry)) {
    const { aws } = getCtx();
    const tok = (await aws.ecr.send(new GetAuthorizationTokenCommand({}))).authorizationData?.[0]?.authorizationToken;
    if (!tok) throw new Error('Couldn\'t get an ECR sign-in token to pull the gateway image');
    const [user, pass] = Buffer.from(tok, 'base64').toString().split(':');
    const login = await docker(['login', '--username', user, '--password-stdin', registry], { input: pass, timeoutMs: 30_000 });
    if (login.code !== 0) throw new Error(`docker login failed: ${login.out.trim().slice(0, 200)}`);
  }
  const pull = await docker(['pull', '--platform', 'linux/amd64', image], { timeoutMs: 600_000 });
  if (pull.code !== 0) throw new Error(`Couldn't pull ${image}: ${pull.out.trim().slice(-200)}`);
}

// The gateway config verifies the database certificate (store.postgres_url ?sslmode=verify-full, CAs from
// NODE_EXTRA_CA_CERTS) and serves HTTPS itself (listen.tls). So the check database gets a certificate for its own
// hostname from a throwaway CA, the gateway trusts only that CA, and it gets a throwaway listener certificate. All of
// it is made inside the database container (its image has openssl). Same steps as build/build.sh.
const TLS_DIR = '/var/lib/postgresql/check-tls';
export const PG_INIT = [
  'set -e',
  `d=${TLS_DIR}; mkdir -p "$d"; cd "$d"`,
  'openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=gateway-check-ca -keyout ca.key -out ca.pem 2>/dev/null',
  'openssl req -newkey rsa:2048 -nodes -subj "/CN=$CHECK_DB_HOST" -keyout server.key -out server.csr 2>/dev/null',
  'printf \'subjectAltName=DNS:%s\\n\' "$CHECK_DB_HOST" >server.ext',
  'openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 30 -extfile server.ext -out server.crt 2>/dev/null',
  'openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=localhost -keyout listen.key -out listen.crt 2>/dev/null',
  // check-db.Dockerfile runs as postgres already; an image that starts as root hands the files to postgres.
  'if [ "$(id -u)" = 0 ]; then chown -R postgres:postgres "$d"; fi; chmod 0600 server.key ca.key',
  'exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file="$d/server.crt" -c ssl_key_file="$d/server.key"',
].join('\n');
export interface CheckTls { ca: string; cert: string; key: string }
/** The throwaway CA and listener certificate of the running check database, or null when it has none. */
async function readTls(): Promise<CheckTls | null> {
  const out: string[] = [];
  for (const f of ['ca.pem', 'listen.crt', 'listen.key']) {
    const r = await docker(['exec', PG, 'cat', `${TLS_DIR}/${f}`], { timeoutMs: 10_000 });
    if (r.code !== 0 || !r.out.includes('-----BEGIN')) return null;
    out.push(r.out);
  }
  return { ca: out[0], cert: out[1], key: out[2] };
}
// The check database is the image build/build.sh uses: build/check-db.Dockerfile (PostgreSQL
// 16 on Alpine, pinned by digest, plus openssl, running as postgres), tagged by the file's content and built once.
// It used to be the stock postgres:16 image by tag, which isn't pinned and carries Debian's snakeoil key.
const CHECK_DB_DOCKERFILE = fileURLToPath(new URL('../../../build/check-db.Dockerfile', import.meta.url));
async function checkDbImage(): Promise<string> {
  const file = await readFile(CHECK_DB_DOCKERFILE, 'utf8');
  const tag = `console-check-db:${createHash('sha256').update(file).digest('hex').slice(0, 12)}`;
  if ((await docker(['image', 'inspect', tag], { timeoutMs: 20_000 })).code === 0) return tag;
  const b = await docker(['build', '--platform', 'linux/amd64', '-q', '-t', tag, '-'], { input: file, timeoutMs: 600_000 });
  if (b.code !== 0) throw new Error(`Couldn't build the check database image: ${b.out.trim().slice(-200)}`);
  return tag;
}
async function ensurePostgres(): Promise<CheckTls> {
  await docker(['network', 'create', NET], { timeoutMs: 20_000 }); // exists → non-zero, fine
  const image = await checkDbImage();
  const running = await docker(['inspect', '-f', '{{.State.Running}} {{.Config.Image}}', PG], { timeoutMs: 20_000 });
  // A check database from before the certificates, on another image (or a stopped one) is replaced.
  if (running.out.trim() !== `true ${image}` || !(await readTls())) {
    await docker(['rm', '-f', PG], { timeoutMs: 20_000 });
    const r = await docker(['run', '-d', '--name', PG, '--network', NET, '--platform', 'linux/amd64', '-e', 'POSTGRES_PASSWORD=x', '-e', 'POSTGRES_USER=x', '-e', 'POSTGRES_DB=claude_gateway',
      '-e', `CHECK_DB_HOST=${PG}`, '--entrypoint', 'sh', image, '-c', PG_INIT], { timeoutMs: 300_000 });
    if (r.code !== 0) throw new Error(`Couldn't start the check database: ${r.out.trim().slice(-200)}`);
  }
  for (let i = 0; i < 40; i++) {
    if ((await docker(['exec', PG, 'pg_isready', '-U', 'x', '-d', 'claude_gateway'], { timeoutMs: 10_000 })).code === 0) {
      const tls = await readTls();
      if (!tls) throw new Error('The check database has no certificates');
      return tls;
    }
    await sleep(500);
  }
  throw new Error('The check database didn\'t become ready');
}

/** Run the gateway on the config until it settles: exits (rejected) or validates its policies and keeps running. */
export const dockerRunner: Runner = async ({ config, target }) => {
  const t0 = Date.now();
  const ping = await docker(['version', '--format', '{{.Server.Version}}'], { timeoutMs: 15_000 });
  if (ping.code !== 0) throw new Error('Docker isn\'t running on this machine. Start Docker Desktop and run the check again.');
  await ensureImage(target.image);
  const tls = await ensurePostgres();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'console-gwcheck-'));
  const file = path.join(dir, 'gateway.yaml');
  await writeFile(file, config, { mode: 0o644 });
  // Throwaway, readable by the image's nonroot user.
  const ca = path.join(dir, 'ca.pem'), cert = path.join(dir, 'cert.pem'), key = path.join(dir, 'key.pem');
  await Promise.all([writeFile(ca, tls.ca, { mode: 0o644 }), writeFile(cert, tls.cert, { mode: 0o644 }), writeFile(key, tls.key, { mode: 0o644 })]);
  const name = `console-gwcheck-${Date.now().toString(36)}`;
  try {
    const env = { ...target.env, NODE_EXTRA_CA_CERTS: '/tmp/check-ca.pem' };
    const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const run = await docker(['run', '-d', '--name', name, '--network', NET, '--platform', 'linux/amd64', '--entrypoint', '/usr/local/bin/claude', ...envArgs,
      '-v', `${file}:/tmp/candidate.yaml:ro`, '-v', `${ca}:/tmp/check-ca.pem:ro`, '-v', `${cert}:/etc/claude/tls/cert.pem:ro`, '-v', `${key}:/etc/claude/tls/key.pem:ro`,
      target.image, 'gateway', '--config', '/tmp/candidate.yaml'], { timeoutMs: 60_000 });
    if (run.code !== 0) throw new Error(`Couldn't start the gateway: ${run.out.trim().slice(-200)}`);
    let passedAt: number | null = null;
    for (;;) {
      await sleep(500);
      const state = (await docker(['inspect', '-f', '{{.State.Running}}', name], { timeoutMs: 10_000 })).out.trim();
      const logs = (await docker(['logs', name], { timeoutMs: 10_000 })).out;
      if (state !== 'true') return { exited: true, logs, ms: Date.now() - t0 };
      if (passedAt === null && PASS_LINE.test(logs)) passedAt = Date.now();
      if ((passedAt !== null && Date.now() - passedAt > 3000) || Date.now() - t0 > 45_000) return { exited: false, logs, ms: Date.now() - t0 };
    }
  } finally {
    await docker(['rm', '-f', name], { timeoutMs: 20_000 });
    await rm(dir, { recursive: true, force: true });
  }
};

/* ---------- public API ---------- */

/** The CodeBuild-backed check (core/builds.ts registers it); used whenever it says it's enabled. */
export interface RemoteCheck { enabled(): boolean; start(config: string): Promise<CheckResult>; find(sha: string): Promise<CheckResult | null> }
let remote: RemoteCheck | null = null;
export function setRemoteCheck(r: RemoteCheck | null): void { remote = r; }

const cache = new Map<string, CheckResult>();
const key = (sha: string, image: string | null) => `${sha}|${image ?? ''}`;
let queue: Promise<unknown> = Promise.resolve();

/** Latest result for this exact config (any image the running service uses now). */
export async function cachedCheck(config: string): Promise<CheckResult | null> {
  const sha = sha256(config);
  if (remote?.enabled()) return remote.find(sha);
  let image: string | null = null;
  try { image = (await runningTarget()).image; } catch { /* unknown image: any result for the sha */ }
  return cache.get(key(sha, image)) ?? (image ? null : [...cache.values()].find((r) => r.sha === sha) ?? null);
}

/** Run the check (one at a time) and remember the result. */
export function runCheck(config: string): Promise<CheckResult> {
  if (remote?.enabled()) return remote.start(config);
  const job = queue.then(async (): Promise<CheckResult> => {
    const sha = sha256(config), at = new Date().toISOString(), t0 = Date.now();
    let target: CheckTarget | null = null;
    try {
      target = await runningTarget();
      // The laptop check boots the running image. During an upgrade (the next build installs another version) that
      // binary isn't the one the config will ship on, and can reject keys only the new version takes. The console's
      // build project checks with the new binary (build.sh); this runner says so instead of giving a wrong verdict.
      const running = versionOf(target.image), build = getCtx().s.gatewayVersion ?? null;
      if (!runnerOverride && running && build && running !== build) {
        return { status: 'error', sha, image: target.image, gatewayVersion: running, ms: Date.now() - t0, at, issues: [], log: [],
          message: `The next build installs gateway ${build}, but this machine can only check with the running ${running} image. Check from the deployed Admin Center (its build project checks with ${build}), or run build/build.sh with MODE=check.` };
      }
      const out = await (runnerOverride ?? dockerRunner)({ config, target });
      const r: CheckResult = { sha, image: target.image, gatewayVersion: versionOf(target.image), ms: out.ms, at, ...parseOutcome(out, { policies: hasPolicies(config) }) };
      if (r.status !== 'error') cache.set(key(sha, target.image), r);
      return r;
    } catch (e) {
      return { status: 'error', sha, image: target?.image ?? null, gatewayVersion: target ? versionOf(target.image) : null, ms: Date.now() - t0, at, message: (e as Error).message, issues: [], log: [] };
    }
  });
  queue = job.catch(() => undefined);
  return job;
}
/** Image tags are <gateway version>-<config sha12>, or <gateway version>-r<N>-<config sha12> for a rebuild. */
export const versionOf = (image: string) => /:(\d+\.\d+\.\d+)(?:-|$)/.exec(image)?.[1] ?? null;

