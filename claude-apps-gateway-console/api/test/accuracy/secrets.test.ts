// Secrets stay on the server: the YAML view, /policies, review changes and rebase conflicts never carry a literal
// secret, and a <redacted> the browser sends back is restored (or refused), never saved as the value.
import { describe, expect, it } from 'vitest';
import { redactYaml, redactChanges, redactConflicts, redactPolicies, restoreRedacted, REDACTED } from '../../src/core/secrets.js';
import { normalize } from '../../src/core/config.js';
import { lineDiff } from '../../src/core/history.js';
import { diffPolicies, matchKey, type RawPolicy } from '../../src/shared/policyEdit.js';

const LITERALS = ['Hunter2pass', 's3cr3tvalue', 'oldsecretvalue', 'ddkey123', 'tok123', 'sk-literal', 'abc-mytoken', 'pem-body-line', 'mcp-literal', '424242'];
const YAML = `# Comment lines stay as written, password: not-a-value
store:
  postgres_url: postgres://gw:Hunter2pass@db:5432/gw?sslmode=require
  password: \${DB_PASSWORD}   # env reference: shown
oidc: { issuer: https://idp.example.com, client_id: abc, client_secret: s3cr3tvalue }
session:
  jwt_secret:
    - oldsecretvalue
    - \${file:/secrets/jwt-secret}
listen:
  tls:
    key: |
      first-block-line
      pem-body-line
      last-block-line
    port_after_key: 8443
telemetry:
  forward_to:
    - url: https://otlp.example.com
      metrics: true
      headers:
        DD-API-KEY: ddkey123
        Authorization: Bearer tok123
        X-Ref: Bearer \${OTLP_TOKEN}
managed:
  policies:
    - match: {}
      code:
        env:
          ANTHROPIC_AUTH_TOKEN: sk-literal
          MY_TOKEN: abc-mytoken
          CLAUDE_CODE_ENABLE_TELEMETRY: "1"
      desktop:
        managedMcpServers:
          - { name: wiki, transport: http, url: https://wiki.example.com, headers: { X-Api-Key: mcp-literal } }
upstreams:
  - provider: anthropic
    auth: { api_key: "424242" }
    use_token_cache: true
`;

describe('redactYaml', () => {
  const out = redactYaml(YAML);
  it.each(LITERALS)('hides %s', (lit) => { expect(out).not.toContain(lit); });
  it('keeps ${…} references, comments, booleans, other values and the line count', () => {
    for (const keep of ['${DB_PASSWORD}', '${file:/secrets/jwt-secret}', 'Bearer ${OTLP_TOKEN}', '# Comment lines stay as written, password: not-a-value', 'postgres://gw:<redacted>@db:5432/gw?sslmode=require', 'client_id: abc', 'CLAUDE_CODE_ENABLE_TELEMETRY: "1"', 'use_token_cache: true', 'port_after_key: 8443', 'url: https://otlp.example.com']) expect(out).toContain(keep);
    expect(out.split('\n').length).toBe(YAML.split('\n').length);
    expect(out.split('\n').indexOf('    port_after_key: 8443')).toBe(YAML.split('\n').indexOf('    port_after_key: 8443'));
  });
  it('text the YAML parser refuses is still redacted line by line', () => {
    const bad = 'oidc:\n  client_secret: s3cr3tvalue\n  bad: [unclosed\nstore:\n  postgres_url: postgres://u:Hunter2pass@h/db\n';
    const r = redactYaml(bad);
    expect(r).not.toContain('s3cr3tvalue');
    expect(r).not.toContain('Hunter2pass');
    expect(r).toContain('client_secret: <redacted>');
  });
  it('a changed literal secret is not a visible change in a version diff', () => {
    const a = 'oidc:\n  client_secret: first-secret\n', b = 'oidc:\n  client_secret: second-secret\n';
    expect(lineDiff(a, b).every((l) => l.t === ' ')).toBe(true);
  });
});

describe('normalize (/policies, previews)', () => {
  it("a role policy's effective settings don't carry the base's literal env or MCP header values", () => {
    const n = normalize(YAML.replace('    - match: {}', '    - match: { groups: [eng] }\n      code: { permissions: { deny: ["Bash(rm *)"] } }\n    - match: {}'), 'file');
    const text = JSON.stringify(n);
    for (const lit of ['sk-literal', 'abc-mytoken', 'mcp-literal']) expect(text).not.toContain(lit);
    const role = n.policies.find((p) => !p.isCatchAll)!;
    expect((role.effective.cli.env as Record<string, unknown>).MY_TOKEN).toBe(REDACTED);
    expect(role.effective.cli.permissions).toEqual({ deny: ['Bash(rm *)'] });
  });
});

const policy = (servers: unknown[], env: Record<string, string> = {}, groups?: string[]): RawPolicy => ({ match: groups ? { groups } : {}, cli: { env }, desktop: { managedMcpServers: servers } });
const docs = (key: string) => ({ name: 'docs', transport: 'http', url: 'https://docs.example.com', headers: { 'X-Api-Key': key } });
const wiki = (key: string) => ({ name: 'wiki', transport: 'http', url: 'https://wiki.example.com', headers: { 'X-Api-Key': key } });
const headerOf = (p: RawPolicy, name: string) => ((p.desktop!.managedMcpServers as Array<{ name: string; headers: Record<string, string> }>).find((s) => s.name === name)!.headers['X-Api-Key']);

describe('restoreRedacted', () => {
  const stored = [policy([docs('docs-key'), wiki('wiki-key')], { MY_TOKEN: 'env-secret' })];
  const ids = [matchKey(stored[0])];
  it('reordered MCP servers get their own secrets back (matched by name)', () => {
    const [red] = redactPolicies(stored);
    const moved = { ...red, desktop: { managedMcpServers: [...(red.desktop!.managedMcpServers as unknown[])].reverse() } };
    const r = restoreRedacted([moved], ids, stored, ids);
    expect(r.unresolved).toEqual([]);
    expect(headerOf(r.policies[0], 'docs')).toBe('docs-key');
    expect(headerOf(r.policies[0], 'wiki')).toBe('wiki-key');
  });
  it('a renamed MCP server keeps its secret (matched by position)', () => {
    const [red] = redactPolicies(stored);
    const servers = structuredClone(red.desktop!.managedMcpServers) as Array<{ name: string }>;
    servers[0].name = 'docs-v2';
    const r = restoreRedacted([{ ...red, desktop: { managedMcpServers: servers } }], ids, stored, ids);
    expect(r.unresolved).toEqual([]);
    expect(headerOf(r.policies[0], 'docs-v2')).toBe('docs-key');
  });
  it('a duplicate gets the source policy\'s secrets through copyOf; without it they are unresolved', () => {
    const [red] = redactPolicies(stored);
    const copy = { ...structuredClone(red), match: { groups: ['eng'] } };
    const r = restoreRedacted([copy, red], ['new:1', ids[0]], stored, ids, { 'new:1': ids[0] });
    expect(r.unresolved).toEqual([]);
    expect(headerOf(r.policies[0], 'docs')).toBe('docs-key');
    expect((r.policies[0].cli!.env as Record<string, string>).MY_TOKEN).toBe('env-secret');
    const lost = restoreRedacted([{ ...structuredClone(red), match: { groups: ['eng'] }, desktop: { managedMcpServers: [{ ...docs(REDACTED), name: 'other' }] } }], ['new:2'], [policy([])], [matchKey(policy([]))]);
    expect(lost.unresolved.map((u) => u.slot)).toEqual(['env.MY_TOKEN', 'mcp.other.headers.X-Api-Key']);
  });
  it("a group override that starts from the base's value gets the base's secret", () => {
    const base = policy([], { MY_TOKEN: 'base-secret' });
    const group = policy([], {}, ['eng']);
    const incoming = [{ ...group, cli: { env: { MY_TOKEN: REDACTED } } }, redactPolicies([base])[0]];
    const sIds = [matchKey(group), matchKey(base)];
    const r = restoreRedacted(incoming, sIds, [group, base], sIds);
    expect(r.unresolved).toEqual([]);
    expect((r.policies[0].cli!.env as Record<string, string>).MY_TOKEN).toBe('base-secret');
  });
  it('a renamed env key holding a literal is unresolved', () => {
    const [red] = redactPolicies(stored);
    const env = { RENAMED_TOKEN: REDACTED };
    const r = restoreRedacted([{ ...red, cli: { env } }], ids, stored, ids);
    expect(r.unresolved.map((u) => u.slot)).toEqual(['env.RENAMED_TOKEN']);
  });
});

describe('review changes and rebase conflicts', () => {
  it('a changed secret shows as changed, with both sides redacted', () => {
    const before = [policy([docs('old-key')], { MY_TOKEN: 'old-env' })], after = [policy([docs('new-key')], { MY_TOKEN: 'new-env' })];
    const cs = redactChanges(diffPolicies(before, after));
    const text = JSON.stringify(cs);
    for (const lit of ['old-key', 'new-key', 'old-env', 'new-env']) expect(text).not.toContain(lit);
    expect(cs.find((c) => c.key === 'cli.env.MY_TOKEN')).toMatchObject({ kind: 'changed', before: REDACTED, after: REDACTED });
    expect(cs.some((c) => c.key === 'desktop.managedMcpServers')).toBe(true);
  });
  it('conflicts on a secret key, or on a whole policy, carry no literal', () => {
    const id = matchKey({ match: {} });
    const cs = redactConflicts([
      { policy: 'Everyone (base)', key: `${id}|cli.env.MY_TOKEN`, base: 'b-env', mine: 'm-env', theirs: 't-env', union: false },
      { policy: 'Everyone (base)', key: `${id}|desktop.managedMcpServers`, base: [docs('b-key')], mine: [docs('m-key')], theirs: [docs('t-key')], union: false },
      { policy: 'Everyone (base)', key: `${id}|*`, base: policy([docs('w-key')]), mine: policy([]), theirs: null, union: false },
    ]);
    const text = JSON.stringify(cs);
    for (const lit of ['b-env', 'm-env', 't-env', 'b-key', 'm-key', 't-key', 'w-key']) expect(text).not.toContain(lit);
    expect(cs[0]).toMatchObject({ base: REDACTED, mine: REDACTED, theirs: REDACTED });
  });
});
