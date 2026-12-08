// Edge requests (WAF log): record → event mapping, tool detection, filters, facets, and the IP owner lookup.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('node:dns', () => ({ promises: {
  reverse: async (ip: string) => (ip === '192.0.2.136' ? ['crawl-192-0-2-136.crawler.example.net'] : []),
  resolve4: async () => ['192.0.2.136'], resolve6: async () => [],
} }));
import { dispatch } from '../../src/router.js';
import { toEdgeEvent } from '../../src/routes/edge.js';
import { toolOf } from '../../src/shared/ua.js';
import { installHarness } from '../harness/setup.js';
import { TEST_CLAIMS } from '../harness/call.js';

type B = Record<string, any>;
const NOW = Date.UTC(2026, 9, 3, 20, 0, 0);
const rec = (o: { ip: string; uri: string; ua?: string; at?: number; action?: string; term?: string; counted?: string[]; groupCount?: string; auth?: boolean; apiKey?: boolean; country?: string }) => ({
  timestamp: o.at ?? NOW, action: o.action ?? 'ALLOW', terminatingRuleId: o.term ?? 'Default_Action',
  nonTerminatingMatchingRules: (o.counted ?? []).map((ruleId) => ({ ruleId, action: 'COUNT' })),
  ruleGroupList: [{ ruleGroupId: 'AWS#AWSManagedRulesAnonymousIpList', terminatingRule: null, nonTerminatingMatchingRules: o.groupCount ? [{ ruleId: o.groupCount }] : [] }],
  ja4Fingerprint: 't13d_abc',
  httpRequest: { clientIp: o.ip, country: o.country ?? 'US', httpMethod: 'GET', uri: o.uri, args: '', requestId: 'r1', headers: [
    { name: 'host', value: 'gw.test' },
    ...(o.ua ? [{ name: 'User-Agent', value: o.ua }] : []),
    ...(o.auth ? [{ name: 'authorization', value: 'REDACTED' }] : []),
    ...(o.apiKey ? [{ name: 'x-api-key', value: 'REDACTED' }] : []),
  ] },
});
const RECORDS = [
  rec({ ip: '198.51.100.10', uri: '/v1/messages', ua: 'claude-cli/2.1.284 (external, local-agent, agent-sdk/0.3.284)', auth: true }),
  rec({ ip: '203.0.113.35', uri: '/v1/organizations/spend_limits', ua: 'node', apiKey: true, at: NOW - 60e3 }),
  rec({ ip: '203.0.113.224', uri: '/etc/passwd', ua: 'Mozilla/5.0 (compatible; Nuclei - Open-source project)', counted: ['UnknownPath'], groupCount: 'HostingProviderIPList', at: NOW - 120e3 }),
  rec({ ip: '203.0.113.224', uri: '/.env', ua: 'Mozilla/5.0 (compatible; Nuclei - Open-source project)', action: 'BLOCK', term: 'UnauthenticatedPerIp', at: NOW - 180e3 }),
  rec({ ip: '192.0.2.136', uri: '/', ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', country: 'US', at: NOW - 240e3 }),
  rec({ ip: '198.51.100.171', uri: '/admin', country: 'FR', counted: ['UnknownPath'], at: NOW - 300e3 }),
];
const get = (path: string, query: Record<string, string> = {}) => dispatch({ method: 'GET', path, query: { range: '1h', ...query }, headers: {}, viewerIp: null, claims: TEST_CLAIMS }) as Promise<{ status: number; body: B }>;

beforeEach(() => {
  installHarness({ insights: (q) => (q.includes('@message') ? RECORDS.filter((r) => !/clientIp = "/.test(q) || q.includes(`"${r.httpRequest.clientIp}"`)).map((r) => ({ '@message': JSON.stringify(r) })) : []) });
});
afterEach(() => vi.unstubAllGlobals());
// A gateway without a WAF (CONNECTIVITY=internal) has no aws-waf-logs- group.
describe('no WAF', () => {
  const noWafGroup = { 'logs.StartQueryCommand': (input: unknown) => {
    if (String((input as { logGroupName?: string }).logGroupName).startsWith('aws-waf-logs-')) {
      throw Object.assign(new Error('The specified log group does not exist.'), { name: 'ResourceNotFoundException' });
    }
    return undefined;
  } };
  it('answers an empty result marked noWaf instead of an error', async () => {
    installHarness({ insights: () => [], awsOverrides: noWafGroup });
    const r = await get('/edge/query');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ noWaf: true, total: 0, events: [] });
  });
});

describe('WAF record → edge event', () => {
  it('reads action, rules (incl. a managed group in count mode), country and tool', () => {
    const e = toEdgeEvent(RECORDS[2]);
    expect(e).toMatchObject({ ip: '203.0.113.224', path: '/etc/passwd', action: 'COUNT', rule: null, country: 'US', tool: { name: 'Nuclei', kind: 'scanner' }, signedIn: false });
    expect(e.counted.sort()).toEqual(['AwsAnonymousIp', 'UnknownPath']);
    expect(toEdgeEvent(RECORDS[3])).toMatchObject({ action: 'BLOCK', rule: 'UnauthenticatedPerIp' });
    expect(toEdgeEvent(RECORDS[0])).toMatchObject({ action: 'ALLOW', signedIn: true, tool: { name: 'Claude Desktop (Code)', kind: 'ours' } });
    expect(toEdgeEvent(RECORDS[1]).tool).toEqual({ name: 'Admin Center (admin API)', kind: 'ours' });
  });
  it('names common tools and treats browser user agents as claims', () => {
    expect(toolOf('OTel-OTLP-Exporter-JavaScript/0.208.0').kind).toBe('ours');
    expect(toolOf('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Claude/1.3.0 Chrome/138 Electron/37 Safari/537.36').name).toBe('Claude Desktop');
    expect(toolOf('curl/8.7.1')).toEqual({ name: 'curl', kind: 'library' });
    expect(toolOf('python-requests/2.31')).toEqual({ name: 'Python requests', kind: 'library' });
    expect(toolOf('Mozilla/5.0 zgrab/0.x')).toEqual({ name: 'ZGrab', kind: 'scanner' });
    expect(toolOf('Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537.36')).toEqual({ name: 'Chrome (claimed)', kind: 'browser' });
    expect(toolOf('')).toEqual({ name: '(no user agent)', kind: 'unknown' });
    expect(toolOf('node')).toEqual({ name: 'Node.js', kind: 'library' }); // without the admin key it's just Node
  });
});

describe('GET /edge/query', () => {
  it('returns events newest first with facets and an allow/count/block series', async () => {
    const r = await get('/edge/query');
    expect(r.status).toBe(200);
    expect(r.body.total).toBe(6);
    expect(r.body.events[0].ip).toBe('198.51.100.10');
    expect(r.body.facets.action).toEqual(expect.arrayContaining([{ v: 'ALLOW', n: 3 }, { v: 'COUNT', n: 2 }, { v: 'BLOCK', n: 1 }]));
    expect(r.body.facets.country).toEqual(expect.arrayContaining([{ v: 'FR', n: 1 }]));
    expect(r.body.facets.rule[0]).toEqual({ v: 'UnknownPath', n: 2 });
    const s = r.body.series.reduce((a: B, p: B) => ({ allow: a.allow + p.allow, count: a.count + p.count, block: a.block + p.block }), { allow: 0, count: 0, block: 0 });
    expect(s).toEqual({ allow: 3, count: 2, block: 1 });
  });
  it('filters by action, rule, tool kind, sign-in and text', async () => {
    expect((await get('/edge/query', { action: 'COUNT' })).body.total).toBe(2);
    expect((await get('/edge/query', { rule: 'UnauthenticatedPerIp' })).body.events.map((e: B) => e.path)).toEqual(['/.env']);
    expect((await get('/edge/query', { kind: 'scanner,crawler' })).body.total).toBe(3);
    expect((await get('/edge/query', { signed: '0' })).body.total).toBe(4);
    expect((await get('/edge/query', { q: 'passwd' })).body.total).toBe(1);
    expect((await get('/edge/query', { ip: '203.0.113.224' })).body.total).toBe(2);
    expect((await get('/edge/query', { ip: 'not-an-ip' })).body.total).toBe(6); // ignored, not injected
  });
});

describe('GET /ip/:ip', () => {
  it('combines the registry owner, forward-confirmed reverse DNS, AWS range and traffic', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('data.iana.org/rdap/ipv4.json')) return new Response(JSON.stringify({ services: [[['192.0.0.0/8'], ['https://rdap.arin.net/registry/']], [['198.0.0.0/8'], ['https://rdap.db.ripe.net/']]] }), { status: 200 });
      if (String(url) === 'https://rdap.arin.net/registry/ip/192.0.2.136') return new Response(JSON.stringify({
        handle: 'NET-192-0-2-0-1', name: 'EXAMPLE-CRAWLER', country: 'US', port43: 'whois.arin.net', type: 'DIRECT ALLOCATION',
        cidr0_cidrs: [{ v4prefix: '192.0.2.0', length: 24 }],
        entities: [{ roles: ['registrant'], vcardArray: ['vcard', [['fn', {}, 'text', 'Example Crawler LLC']]], entities: [{ roles: ['abuse'], vcardArray: ['vcard', [['email', {}, 'text', 'abuse@example.net']]] }] }],
      }), { status: 200 });
      if (String(url).includes('ip-ranges.amazonaws.com')) return new Response(JSON.stringify({ prefixes: [{ ip_prefix: '203.0.113.0/25', service: 'EC2', region: 'us-east-1' }] }), { status: 200 });
      return new Response('{}', { status: 404 });
    }));
    const r = await get('/ip/192.0.2.136');
    expect(r.status).toBe(200);
    expect(r.body.owner).toMatchObject({ org: 'Example Crawler LLC', name: 'EXAMPLE-CRAWLER', range: '192.0.2.0/24', country: 'US', abuse: 'abuse@example.net', registry: 'arin.net' });
    expect(r.body.reverseDns).toEqual({ name: 'crawl-192-0-2-136.crawler.example.net', confirmed: true });
    expect(r.body.aws).toBeNull();
    expect(r.body.traffic).toMatchObject({ requests: 1, tools: [{ v: 'Googlebot', n: 1 }], signedIn: false });
  });
  it('rejects anything that is not an IP address', async () => {
    expect((await get('/ip/example.com')).status).toBe(400);
  });
});
