// Local edit mode end to end, in-process: drafts, optimistic concurrency, presence, rebase, review, publish.
// Works on a temp copy of the fixture gateway.yaml + a template derived from it; never touches real files.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dispatch } from '../../src/router.js';
import { enableLocalEdits, disableLocalEditsForTests, type Req } from '../../src/core/http.js';
import { readEditable, writePolicies } from '../../src/core/gatewayYaml.js';
import { matchKey } from '../../src/shared/policyEdit.js';
import { installHarness } from '../harness/setup.js';
import { __setGatewayCheckForTests } from '../../src/core/gatewayCheck.js';
import { TEST_CLAIMS } from '../harness/call.js';
import { FIXTURES_DIR } from '../harness/fixtures.js';
import { FIXED_NOW } from '../harness/settings.js';

let dir = '', configFile = '', templateFile = '';
type B = Record<string, any>;
const call = async (method: string, p: string, opts: { body?: unknown; session?: string; version?: number } = {}) => {
  const headers: Req['headers'] = {};
  if (opts.session !== undefined) headers['x-console-session'] = opts.session;
  if (opts.version !== undefined) headers['if-match'] = String(opts.version);
  const r = await dispatch({ method, path: p, query: {}, headers, viewerIp: null, claims: TEST_CLAIMS, body: opts.body });
  return r as { status: number; body: B };
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'console-drafts-'));
  configFile = path.join(dir, 'gateway.yaml'); templateFile = path.join(dir, 'gateway.yaml.template');
  const text = await readFile(path.join(FIXTURES_DIR, 'gateway.yaml'), 'utf8');
  await writeFile(configFile, text);
  await writeFile(templateFile, text.replace(/public_url: .*/, 'public_url: @@PUBLIC_URL@@'));
  installHarness({ settings: { configFile, templateFile, localDir: path.join(dir, '.local'), gatewayVersion: '2.1.274' } });
  enableLocalEdits();
  // The real check boots the gateway in Docker; here a fake gateway accepts every config.
  __setGatewayCheckForTests({ target: async () => ({ image: 'acct.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-abc', env: {} }), runner: async () => ({ exited: false, logs: 'info managed settings: configured', ms: 5 }) });
});
afterEach(async () => { disableLocalEditsForTests(); __setGatewayCheckForTests(null); vi.setSystemTime(FIXED_NOW); await rm(dir, { recursive: true, force: true }); });

describe('edit mode gate', () => {
  it('stays read-only (405) unless local edits are enabled, and hides the draft routes', async () => {
    disableLocalEditsForTests();
    expect((await call('POST', '/drafts', { body: {}, session: 's1' })).status).toBe(405);
    expect((await call('GET', '/drafts')).status).toBe(404);
  });
  it('reports edit mode in /meta', async () => {
    const r = await call('GET', '/meta');
    expect(r.body).toMatchObject({ readOnly: false, editMode: 'local' });
  });
});

describe('drafts', () => {
  it('creates, edits with If-Match, reviews and publishes into gateway.yaml and the template', async () => {
    const created = await call('POST', '/drafts', { body: { kind: 'policies', title: 'Add Engineering' }, session: 's1' });
    expect(created.status).toBe(201);
    const d = created.body.draft;
    expect(d.version).toBe(1);
    expect(created.body.stale).toBe(false);

    const eng = { name: 'Engineering', match: { groups: ['eng'] }, cli: { availableModels: [d.policies.at(-1).cli.availableModels[0]] } };
    const put = await call('PUT', `/drafts/${d.id}`, { body: { policies: [eng, ...d.policies], ids: ['new:x', ...d.ids] }, session: 's1', version: 1 });
    expect(put.status).toBe(200);
    expect(put.body.draft.version).toBe(2);
    expect(put.body.changes.map((c: B) => c.kind)).toContain('added');

    // Stale version → 409; no If-Match → 428.
    expect((await call('PUT', `/drafts/${d.id}`, { body: { title: 'x' }, session: 's1', version: 1 })).status).toBe(409);
    expect((await call('PUT', `/drafts/${d.id}`, { body: { title: 'x' }, session: 's1' })).status).toBe(428);

    const diff = await call('GET', `/drafts/${d.id}/diff`);
    expect(diff.status).toBe(200);
    expect(diff.body.yaml.added).toBeGreaterThan(0);
    expect(diff.body.files.template.ok).toBe(true);
    expect(diff.body.clients.some((c: B) => c.policy === 'Engineering' && c.status === 'added')).toBe(true);

    const before = await readFile(configFile, 'utf8');
    expect((await call('POST', `/drafts/${d.id}/check`, { session: 's1' })).body.result.status).toBe('passed');
    const pub = await call('POST', `/drafts/${d.id}/publish`, { session: 's1', version: 2 });
    expect(pub.status).toBe(200);
    expect(pub.body.template.written).toBe(true);
    const after = await readFile(configFile, 'utf8');
    expect(after).not.toBe(before);
    expect(readEditable(after).policies[0]).toMatchObject({ name: 'Engineering', match: { groups: ['eng'] } });
    const tpl = await readFile(templateFile, 'utf8');
    expect(tpl).toContain('# name: Engineering');
    expect(tpl).toContain('public_url: @@PUBLIC_URL@@'); // rest of the template untouched
    // Backup kept, draft gone, log written.
    const pubDir = path.join(dir, '.local', 'published');
    expect((await readdir(pubDir)).some((n) => n.endsWith('.jsonl'))).toBe(true);
    expect((await call('GET', `/drafts/${d.id}`)).status).toBe(404);
    expect((await call('GET', '/publishes')).body.entries).toHaveLength(1);
    // /config now serves the published file.
    const cfg = await call('GET', '/config');
    expect(cfg.body.policies[0].match).toEqual({ groups: ['eng'] });
  });

  it('refuses publish with lint errors (422) and with no changes (409)', async () => {
    const { body } = await call('POST', '/drafts', { body: { kind: 'policies' }, session: 's1' });
    const d = body.draft;
    expect((await call('POST', `/drafts/${d.id}/publish`, { session: 's1', version: 1 })).status).toBe(409);
    const bad = { match: { groups: [] } };
    await call('PUT', `/drafts/${d.id}`, { body: { policies: [bad, ...d.policies], ids: ['new:y', ...d.ids] }, session: 's1', version: 1 });
    const r = await call('POST', `/drafts/${d.id}/publish`, { session: 's1', version: 2 });
    expect(r.status).toBe(422);
    expect(r.body.lints.some((l: B) => l.key === 'match.groups')).toBe(true);
  });

  it('locks a draft to the session editing it, until it goes quiet or is taken over', async () => {
    const { body } = await call('POST', '/drafts', { body: { kind: 'policies' }, session: 's1' });
    const id = body.draft.id;
    const hb = await call('POST', `/drafts/${id}/heartbeat`, { session: 's2' });
    expect(hb.body.mine).toBe(false);
    expect((await call('PUT', `/drafts/${id}`, { body: { title: 'x' }, session: 's2', version: 1 })).status).toBe(423);
    const tk = await call('POST', `/drafts/${id}/takeover`, { session: 's2' });
    expect(tk.body.previousHolder.session).toBe('s1');
    expect((await call('PUT', `/drafts/${id}`, { body: { title: 'x' }, session: 's1', version: 1 })).status).toBe(423);
    vi.setSystemTime(FIXED_NOW + 60_000);
    expect((await call('POST', `/drafts/${id}/heartbeat`, { session: 's1' })).body.mine).toBe(true);
  });

  it('marks a draft stale when someone else publishes, then rebases it', async () => {
    const a = (await call('POST', '/drafts', { body: { kind: 'policies' }, session: 'a' })).body.draft;
    const b = (await call('POST', '/drafts', { body: { kind: 'policies' }, session: 'b' })).body.draft;
    const base = a.policies.at(-1);
    // A changes the base's desktop; B adds a group policy.
    await call('PUT', `/drafts/${a.id}`, { body: { policies: [{ ...base, desktop: { ...(base.desktop ?? {}), chatTabEnabled: false } }], ids: a.ids.slice(-1) }, session: 'a', version: 1 });
    expect((await call('POST', `/drafts/${a.id}/check`, { session: 'a' })).body.result.status).toBe('passed');
    expect((await call('POST', `/drafts/${a.id}/publish`, { session: 'a', version: 2 })).status).toBe(200);
    const ops = { name: 'Ops', match: { groups: ['ops'] } };
    await call('PUT', `/drafts/${b.id}`, { body: { policies: [ops, ...b.policies], ids: ['new:o', ...b.ids] }, session: 'b', version: 1 });
    const g = await call('GET', `/drafts/${b.id}`);
    expect(g.body.stale).toBe(true);
    expect((await call('POST', `/drafts/${b.id}/publish`, { session: 'b', version: 2 })).status).toBe(409);
    const rb = await call('POST', `/drafts/${b.id}/rebase`, { session: 'b' });
    expect(rb.body.rebased).toBe(true);
    expect(rb.body.stale).toBe(false);
    const ps = rb.body.draft.policies;
    expect(ps[0].name).toBe('Ops');
    expect(ps.at(-1).desktop.chatTabEnabled).toBe(false);
    expect(rb.body.draft.ids.at(-1)).toBe(matchKey({ match: {} }));
    expect((await call('POST', `/drafts/${b.id}/check`, { session: 'b' })).body.result.status).toBe('passed');
    expect((await call('POST', `/drafts/${b.id}/publish`, { session: 'b', version: rb.body.draft.version })).status).toBe(200);
  });

  it('never sends literal secrets to the browser and restores them on save', async () => {
    const text = await readFile(configFile, 'utf8');
    const e = readEditable(text);
    const base = e.policies.at(-1)!;
    const withSecret = { ...base, cli: { ...(base.cli ?? {}), env: { MY_TOKEN: 'literal-value-123', REF_TOKEN: '${REF_TOKEN}' } } };
    const created = await call('POST', '/drafts', { body: { kind: 'policies', policies: [withSecret], ids: [matchKey(base)] }, session: 's' });
    const env = created.body.draft.policies[0].cli.env;
    expect(env).toEqual({ MY_TOKEN: '<redacted>', REF_TOKEN: '${REF_TOKEN}' });
    const id = created.body.draft.id;
    await call('PUT', `/drafts/${id}`, { body: { policies: created.body.draft.policies, ids: created.body.draft.ids }, session: 's', version: 1 });
    const stored = JSON.parse(await readFile(path.join(dir, '.local', 'drafts', `${id}.json`), 'utf8'));
    expect(stored.policies[0].cli.env.MY_TOKEN).toBe('literal-value-123');
  });

  it('edits the model catalog and flags removing a model a policy still offers', async () => {
    const d = (await call('POST', '/drafts', { body: { kind: 'catalog' }, session: 's' })).body.draft;
    const offered = readEditable(await readFile(configFile, 'utf8')).policies.flatMap((p) => (p.cli?.availableModels as string[] | undefined) ?? []);
    const r = await call('PUT', `/drafts/${d.id}`, { body: { models: d.models.filter((m: B) => m.id !== offered[0]) }, session: 's', version: 1 });
    expect(r.body.lints.some((l: B) => /still offers/.test(l.message))).toBe(true);
    expect((await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: 2 })).status).toBe(422);
  });

  // Platform › Insights: switches in, native keys out. Only the collector destination's `logs`
  // and the Everyone policy's env / desktop keys change; group policies and every other key stay as they were.
  it('insights: turns on events, client names and Desktop events in one draft, and writes only those keys', async () => {
    const before = await readFile(configFile, 'utf8');
    const created = await call('POST', '/drafts', { body: { kind: 'insights', insights: { events: true, clientNames: true, desktopEvents: 'info' } }, session: 's' });
    expect(created.status).toBe(201);
    const d = created.body.draft;
    expect(d).toMatchObject({ kind: 'insights', title: 'Insights settings', insights: { events: true, clientNames: true, desktopEvents: 'info' } });
    expect(created.body.errors).toBe(0);
    expect(created.body.changes.length).toBeGreaterThan(0);
    // A second "open" from another tab gets the same draft, with its switches merged in.
    const again = await call('POST', '/drafts', { body: { kind: 'insights', insights: { repositories: true } }, session: 's' });
    expect(again.body.draft.id).toBe(d.id);
    expect(again.body.draft.insights).toMatchObject({ events: true, clientNames: true, desktopEvents: 'info', repositories: true });
    // Bad switch values are refused.
    expect((await call('PUT', `/drafts/${d.id}`, { body: { insights: { desktopEvents: 'loud' } }, session: 's', version: again.body.draft.version })).status).toBe(400);
    expect((await call('POST', `/drafts/${d.id}/check`, { session: 's' })).body.result.status).toBe('passed');
    const pub = await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: again.body.draft.version });
    expect(pub.status).toBe(200);
    const after = await readFile(configFile, 'utf8');
    const ed = readEditable(after);
    expect(ed.telemetry.forward_to).toEqual([{ url: 'http://localhost:4318', metrics: true, logs: true }]);
    const base = ed.policies.find((p) => !p.match.groups && !p.match.email_domain)!;
    expect(base.cli!.env).toMatchObject({ OTEL_METRICS_INCLUDE_ENTRYPOINT: 'true', OTEL_METRICS_INCLUDE_VERSION: 'true', OTEL_METRICS_INCLUDE_REPOSITORY: 'true',
      OTEL_LOG_USER_PROMPTS: '0', OTEL_LOG_ASSISTANT_RESPONSES: '0', OTEL_LOG_TOOL_DETAILS: '0', OTEL_LOG_RAW_API_BODIES: '0' });
    expect((base.desktop as B).otlpDesktopLogLevel).toBe('info');
    // Everything else in the base policy, and every group policy, is unchanged.
    const was = readEditable(before);
    const wasBase = was.policies.find((p) => !p.match.groups && !p.match.email_domain)!;
    expect(base.cli!.availableModels).toEqual(wasBase.cli!.availableModels);
    expect(ed.policies.filter((p) => p !== base)).toEqual(was.policies.filter((p) => p !== wasBase));
    // Turning them off again removes the keys it added (the content switches stay at "0").
    const off = await call('POST', '/drafts', { body: { kind: 'insights', insights: { events: false, clientNames: false, repositories: false, desktopEvents: 'error' } }, session: 's' });
    expect((await call('POST', `/drafts/${off.body.draft.id}/check`, { session: 's' })).body.result.status).toBe('passed');
    expect((await call('POST', `/drafts/${off.body.draft.id}/publish`, { session: 's', version: off.body.draft.version })).status).toBe(200);
    const ed2 = readEditable(await readFile(configFile, 'utf8'));
    expect(ed2.telemetry.forward_to).toEqual([{ url: 'http://localhost:4318', metrics: true, logs: false }]);
    const base2 = ed2.policies.find((p) => !p.match.groups && !p.match.email_domain)!;
    expect(Object.keys(base2.cli!.env as B).filter((k) => k.startsWith('OTEL_METRICS_INCLUDE'))).toEqual([]);
    expect((base2.desktop as B).otlpDesktopLogLevel).toBeUndefined();
  });
  it('edits the telemetry block: lints, change list, publish touches only telemetry: and keeps its comments', async () => {
    const created = await call('POST', '/drafts', { body: { kind: 'telemetry' }, session: 's' });
    expect(created.status).toBe(201);
    const d = created.body.draft;
    expect(d.kind).toBe('telemetry');
    expect(d.telemetry.forward_to).toEqual([{ url: 'http://localhost:4318', metrics: true }]);
    expect(created.body.changes).toEqual([]);
    // Errors block: an empty url, a plain-http remote destination, a destination with every signal off.
    let r = await call('PUT', `/drafts/${d.id}`, { body: { telemetry: { forward_to: [{ url: '' }, { url: 'http://collector.example.com', metrics: false }] } }, session: 's', version: 1 });
    expect(r.body.lints.map((l: B) => l.message)).toEqual(expect.arrayContaining([expect.stringMatching(/needs a URL/), expect.stringMatching(/use HTTPS/), expect.stringMatching(/every signal off/)]));
    expect((await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: 2 })).status).toBe(422);
    // A valid change: add an HTTPS destination with traces (warning only) and a resource attribute.
    r = await call('PUT', `/drafts/${d.id}`, { body: { telemetry: { forward_to: [{ url: 'http://localhost:4318', metrics: true }, { url: 'https://otel.example.com/v1', metrics: true, traces: true }], resource_attributes: { 'deployment.environment': 'prod' } } }, session: 's', version: 2 });
    expect(r.body.errors).toBe(0);
    expect(r.body.warnings).toBeGreaterThan(0);
    expect(r.body.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ policy: 'Destinations', kind: 'added', after: 'https://otel.example.com/v1' }),
      expect.objectContaining({ policy: 'Resource attributes', kind: 'set', key: 'deployment.environment', after: 'prod' }),
    ]));
    const diff = await call('GET', `/drafts/${d.id}/diff`, { session: 's' });
    expect(diff.body.yaml.removed).toBe(0);
    expect(diff.body.files.template.ok).toBe(true);
    const before = await readFile(configFile, 'utf8');
    expect((await call('POST', `/drafts/${d.id}/check`, { session: 's' })).body.result.status).toBe('passed');
    const pub = await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: 3 });
    expect(pub.status).toBe(200);
    const after = await readFile(configFile, 'utf8');
    expect(readEditable(after).telemetry).toEqual({ forward_to: [{ url: 'http://localhost:4318', metrics: true }, { url: 'https://otel.example.com/v1', metrics: true, traces: true }], resource_attributes: { 'deployment.environment': 'prod' } });
    expect(after).toContain('# Default is metrics-only.'); // comment inside the block survives
    // Nothing outside the telemetry block moved.
    const strip = (t: string) => t.replace(/\ntelemetry:[\s\S]*?(?=\n[A-Za-z_][\w-]*\s*:)/, '\ntelemetry: X');
    expect(strip(after)).toBe(strip(before));
    expect(readEditable(await readFile(configFile.replace(/gateway\.yaml$/, 'gateway.yaml.template'), 'utf8')).telemetry.resource_attributes).toEqual({ 'deployment.environment': 'prod' });
  });
});

describe('secrets in drafts', () => {
  /** gateway.yaml edited by hand (the console's lint refuses literal credentials): a literal secret in the base policy's
   *  env and two MCP servers with header values. `env` changes only that env value (another admin's hand edit). */
  async function withSecrets(env = 'literal-value-123') {
    const text = await readFile(configFile, 'utf8');
    const e = readEditable(text);
    const base = e.policies.at(-1)!;
    const withSecret = { ...base, cli: { ...(base.cli ?? {}), env: { MY_TOKEN: env } }, desktop: { ...(base.desktop ?? {}), managedMcpServers: [
      { name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', headers: { 'X-Team': 'docs-routing-value' } },
      { name: 'wiki', transport: 'http', url: 'https://wiki.example.com/mcp', headers: { 'X-Team': 'wiki-routing-value' } },
    ] } };
    // The fixture has only the base; add a group policy with its own secret.
    const group = { name: 'Eng', match: { groups: ['eng'] }, cli: { env: { GROUP_TOKEN: 'group-literal-555' } } };
    const others = e.policies.slice(0, -1).filter((x) => matchKey(x) !== matchKey(group));
    await writeFile(configFile, writePolicies(text, [group, ...others, withSecret], [e.policies.some((x) => matchKey(x) === matchKey(group)) ? matchKey(group) : 'new:eng', ...others.map(matchKey), matchKey(base)]));
    return { baseId: matchKey(base), groupId: matchKey(group) };
  }
  const LITERALS = ['literal-value-123', 'docs-routing-value', 'wiki-routing-value'];
  it('a draft that changes a secret shows the change with both sides redacted, never the values', async () => {
    const created = await call('POST', '/drafts', { body: { kind: 'policies' }, session: 's' });
    const d = created.body.draft;
    const base = d.policies.at(-1);
    const next = [...d.policies.slice(0, -1), { ...base, cli: { ...(base.cli ?? {}), env: { MY_TOKEN: 'new-literal-456' } } }];
    const r = await call('PUT', `/drafts/${d.id}`, { body: { policies: next, ids: d.ids }, session: 's', version: 1 });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain('new-literal-456');
    expect(r.body.changes).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'cli.env.MY_TOKEN', kind: 'set', after: '<redacted>' })]));
    const got = await call('GET', `/drafts/${d.id}`);
    expect(JSON.stringify(got.body)).not.toContain('new-literal-456');
  });
  it('reordering MCP servers keeps each one\'s headers; review, rebase conflicts and the YAML diff carry no literal', async () => {
    const { baseId } = await withSecrets();
    const created = await call('POST', '/drafts', { body: { kind: 'policies' }, session: 's' });
    const d = created.body.draft;
    expect(JSON.stringify(created.body)).not.toMatch(new RegExp(LITERALS.join('|')));
    const i = d.ids.indexOf(baseId);
    const base = d.policies[i];
    const moved = { ...base, desktop: { ...base.desktop, managedMcpServers: [...base.desktop.managedMcpServers].reverse() } };
    const ps = [...d.policies]; ps[i] = moved;
    const r = await call('PUT', `/drafts/${d.id}`, { body: { policies: ps, ids: d.ids }, session: 's', version: 1 });
    expect(r.status).toBe(200);
    const stored = JSON.parse(await readFile(path.join(dir, '.local', 'drafts', `${d.id}.json`), 'utf8'));
    expect(stored.policies[i].desktop.managedMcpServers.map((s: B) => [s.name, s.headers['X-Team']])).toEqual([['wiki', 'wiki-routing-value'], ['docs', 'docs-routing-value']]);
    const diff = await call('GET', `/drafts/${d.id}/diff`);
    expect(JSON.stringify(diff.body)).not.toMatch(new RegExp(LITERALS.join('|')));
    // Someone else changes the same secret in gateway.yaml: the conflict shows it redacted.
    await withSecrets('theirs-literal-789');
    const mine = [...r.body.draft.policies]; mine[i] = { ...mine[i], cli: { ...mine[i].cli, env: { MY_TOKEN: 'mine-literal-000' } } };
    const v = (await call('PUT', `/drafts/${d.id}`, { body: { policies: mine, ids: r.body.draft.ids }, session: 's', version: 2 })).body.draft.version;
    const rb = await call('POST', `/drafts/${d.id}/rebase`, { session: 's', version: v });
    expect(rb.body.conflicts.map((c: B) => c.key.split('|').pop())).toEqual(['cli.env.MY_TOKEN']);
    expect(rb.body.conflicts[0]).toMatchObject({ mine: '<redacted>', theirs: '<redacted>', base: '<redacted>' });
    expect(JSON.stringify(rb.body)).not.toMatch(/theirs-literal-789|mine-literal-000|literal-value-123/);
  });
  it('a duplicated policy gets the source\'s secrets (copyOf); a <redacted> with no saved value is refused on save', async () => {
    const { baseId, groupId } = await withSecrets();
    const created = await call('POST', '/drafts', { body: { kind: 'policies', origin: 'duplicate' }, session: 's' });
    const d = created.body.draft;
    const copyOf = (src: B, name: string) => ({ ...structuredClone(src), name, match: { groups: [`${name}-group`] } });
    const group = copyOf(d.policies[d.ids.indexOf(groupId)], 'Copy');
    // Without copyOf the server can't know where the group policy's secret comes from: refused, nothing saved.
    const refused = await call('PUT', `/drafts/${d.id}`, { body: { policies: [group, ...d.policies], ids: ['new:copy', ...d.ids] }, session: 's', version: 1 });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ error: 'redacted_value', detail: { message: expect.stringMatching(/^Copy · env GROUP_TOKEN: the value shows as <redacted>/) } });
    // With copyOf (what Duplicate sends): the copy's secrets come from its source, the base's from the base.
    const base = copyOf(d.policies[d.ids.indexOf(baseId)], 'BaseCopy');
    const ok = await call('PUT', `/drafts/${d.id}`, { body: { policies: [group, base, ...d.policies], ids: ['new:copy', 'new:base', ...d.ids], copyOf: { 'new:copy': groupId, 'new:base': baseId } }, session: 's', version: 1 });
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.body)).not.toMatch(/group-literal-555|literal-value-123|docs-routing-value/);
    const stored = JSON.parse(await readFile(path.join(dir, '.local', 'drafts', `${d.id}.json`), 'utf8'));
    expect(stored.policies[0].cli.env.GROUP_TOKEN).toBe('group-literal-555');
    expect(stored.policies[1].cli.env.MY_TOKEN).toBe('literal-value-123');
    expect(stored.policies[1].desktop.managedMcpServers.map((x: B) => x.headers['X-Team'])).toEqual(['docs-routing-value', 'wiki-routing-value']);
  });
  it('check and publish refuse a draft that would add <redacted> to gateway.yaml', async () => {
    const created = await call('POST', '/drafts', { body: { kind: 'policies' }, session: 's' });
    const d = created.body.draft;
    // A draft saved before this check existed: the placeholder is already in the stored draft.
    const file = path.join(dir, '.local', 'drafts', `${d.id}.json`);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    stored.policies.at(-1).desktop = { ...(stored.policies.at(-1).desktop ?? {}), managedMcpServers: [{ name: 'docs', transport: 'http', url: 'https://docs.example.com/mcp', headers: { 'X-Team': '<redacted>' } }] };
    await writeFile(file, JSON.stringify(stored));
    const chk = await call('POST', `/drafts/${d.id}/check`, { session: 's' });
    expect(chk).toMatchObject({ status: 422, body: { error: 'redacted_value' } });
    const pub = await call('POST', `/drafts/${d.id}/publish`, { session: 's', version: 1 });
    expect(pub).toMatchObject({ status: 422, body: { error: 'redacted_value' } });
    expect(await readFile(configFile, 'utf8')).not.toContain('<redacted>');
  });
});

describe('telemetry keys the Admin Center does not edit', () => {
  const HEADERS = '    - url: http://localhost:4318\n      headers:\n        Authorization: Bearer otlp-literal-321\n        X-Scope: team-a\n      timeout: 10s\n';
  beforeEach(async () => {
    const text = await readFile(configFile, 'utf8');
    await writeFile(configFile, text.replace('    - url: http://localhost:4318\n', HEADERS));
  });
  const publish = async (forward_to: unknown[]) => {
    const created = await call('POST', '/drafts', { body: { kind: 'telemetry' }, session: 's' });
    expect(JSON.stringify(created.body)).not.toContain('otlp-literal-321');
    const r = await call('PUT', `/drafts/${created.body.draft.id}`, { body: { telemetry: { forward_to } }, session: 's', version: 1 });
    expect((await call('POST', `/drafts/${created.body.draft.id}/check`, { session: 's' })).body.result.status).toBe('passed');
    expect((await call('POST', `/drafts/${created.body.draft.id}/publish`, { session: 's', version: 2 })).status).toBe(200);
    return { lints: r.body.lints as B[], after: await readFile(configFile, 'utf8') };
  };
  it('a destination keeps its headers and other keys through a publish, a signal change and a path fix', async () => {
    let r = await publish([{ url: 'http://localhost:4318', metrics: true, logs: true }, { url: 'https://otel.example.com', metrics: true }]);
    expect(r.after).toContain(HEADERS.trimEnd());
    expect(r.lints.some((l) => /doesn't edit/.test(l.message))).toBe(false);
    r = await publish([{ url: 'http://localhost:4318/otlp', metrics: true }]);
    expect(r.after).toMatch(/- url: http:\/\/localhost:4318\/otlp[\s\S]*Authorization: Bearer otlp-literal-321[\s\S]*timeout: 10s/);
  });
  it('they never follow a destination to another host, and the draft warns before they are dropped', async () => {
    const r = await publish([{ url: 'https://other-collector.example.com', metrics: true }]);
    expect(r.after).not.toContain('otlp-literal-321');
    expect(r.lints).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'warning', message: expect.stringMatching(/http:\/\/localhost:4318 has settings the Admin Center doesn't edit \(headers, timeout\)/) })]));
  });
});
