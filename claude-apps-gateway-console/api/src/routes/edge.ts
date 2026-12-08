// Edge requests: what reached the gateway's load balancer, from the WAF log (aws-waf-logs-<gateway>).
// Who (client IP, and the network that owns it), from where (country, from the WAF's geo lookup) and with
// which tool (user agent), plus what the WAF did (allowed, would block in count mode, blocked) and why.
//
//   GET /edge/query?range|from|to&action&rule&country&ip&tool&kind&signed&q   events + facets + histogram
//   GET /ip/:ip                                                                who owns an IP (RDAP), reverse DNS, and
//                                                                              its traffic across the WAF and gateway logs
//
// Credentials never reach this code: the WAF redacts authorization, cookie and x-api-key at the source; they
// arrive as "REDACTED". The IP lookup sends only the IP address to the regional internet registry that
// holds it (ARIN, RIPE, APNIC, LACNIC, AFRINIC), found through IANA's RDAP bootstrap list.
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { getCtx } from '../core/ctx.js';
import { cached, TTL } from '../core/cache.js';
import { HttpError, ok, parseRange, q1, route, type Route } from '../core/http.js';
import { insights, AUDIT_FIELDS, type Row } from '../core/logs.js';
import { binFor } from './monitoring.js';
import { toolOf, type Tool } from '../shared/ua.js';

type Dict = Record<string, unknown>;
export type EdgeAction = 'ALLOW' | 'COUNT' | 'BLOCK' | 'CAPTCHA' | 'CHALLENGE';
export interface EdgeEvent {
  ts: string; ip: string; country: string | null; method: string; path: string; query: string | null; host: string | null;
  /** COUNT = allowed, but a count-mode rule matched (it would be blocked once the rules are enforced). */
  action: EdgeAction; rule: string | null; counted: string[];
  ua: string | null; tool: Tool; signedIn: boolean; apiKey: boolean;
  ja4: string | null; requestId: string | null; headers: Array<{ name: string; value: string }>;
}

/** Our WAF rule names and managed rule groups → the names people see. */
export const RULE_LABEL: Record<string, string> = {
  AwsIpReputation: 'IP reputation', AwsKnownBadInputs: 'Known bad inputs', AwsAnonymousIp: 'Anonymous IP (VPN, Tor, hosting)',
  UnauthenticatedPerIp: 'Rate limit 300 / 5 min', UnauthenticatedPerIpStrict: 'Rate limit 100 / 5 min', UnknownPath: 'Unknown path', AdminApiAllowlist: 'Admin API (not the Admin Center)',
};
const GROUP_RULE: Record<string, string> = {
  'AWS#AWSManagedRulesAmazonIpReputationList': 'AwsIpReputation', 'AWS#AWSManagedRulesKnownBadInputsRuleSet': 'AwsKnownBadInputs',
  'AWS#AWSManagedRulesAnonymousIpList': 'AwsAnonymousIp',
};

/** One raw WAF log record → the fields the Logs view shows. */
export function toEdgeEvent(raw: Dict): EdgeEvent {
  const r = (raw.httpRequest ?? {}) as Dict;
  const headers = ((r.headers ?? []) as Array<{ name: string; value: string }>).map((h) => ({ name: String(h.name).toLowerCase(), value: String(h.value) }));
  const header = (n: string) => headers.find((h) => h.name === n)?.value ?? null;
  const counted = new Set<string>();
  for (const x of (raw.nonTerminatingMatchingRules ?? []) as Array<{ ruleId: string }>) counted.add(x.ruleId);
  // A managed rule group in count mode reports its match inside ruleGroupList.
  for (const g of (raw.ruleGroupList ?? []) as Array<{ ruleGroupId: string; terminatingRule: unknown; nonTerminatingMatchingRules?: unknown[] }>) {
    if (g.terminatingRule || g.nonTerminatingMatchingRules?.length) counted.add(GROUP_RULE[g.ruleGroupId] ?? g.ruleGroupId);
  }
  const term = String(raw.terminatingRuleId ?? '');
  const blocked = raw.action !== 'ALLOW' && raw.action !== 'COUNT';
  if (blocked && term) counted.delete(term);
  const action: EdgeAction = blocked ? (raw.action as EdgeAction) : counted.size ? 'COUNT' : 'ALLOW';
  const path = String(r.uri ?? '/');
  const ua = header('user-agent');
  const apiKey = header('x-api-key') !== null;
  return {
    ts: new Date(Number(raw.timestamp)).toISOString(), ip: String(r.clientIp ?? ''), country: (r.country as string) || null,
    method: String(r.httpMethod ?? ''), path, query: (r.args as string) || null, host: header('host'),
    action, rule: blocked && term !== 'Default_Action' ? term : null, counted: [...counted],
    ua, tool: toolOf(ua, { apiKey, path }),
    // The WAF redacts the value, so a present authorization header is what we can see: the client sent a token.
    signedIn: header('authorization') !== null, apiKey,
    ja4: (raw.ja4Fingerprint as string) || null, requestId: (r.requestId as string) || null, headers,
  };
}

export interface EdgeFilter { action?: string; rule?: string; country?: string; ip?: string; tool?: string; kind?: string; signed?: string; q?: string }
export function matches(e: EdgeEvent, f: EdgeFilter): boolean {
  if (f.action && e.action !== f.action) return false;
  if (f.rule && e.rule !== f.rule && !e.counted.includes(f.rule)) return false;
  if (f.country && (e.country ?? '—') !== f.country) return false;
  if (f.ip && e.ip !== f.ip) return false;
  if (f.tool && e.tool.name !== f.tool) return false;
  if (f.kind && !f.kind.split(',').includes(e.tool.kind)) return false;
  if (f.signed === '1' && !(e.signedIn || e.apiKey)) return false;
  if (f.signed === '0' && (e.signedIn || e.apiKey)) return false;
  if (f.q) { const q = f.q.toLowerCase(); if (![e.ip, e.path, e.query ?? '', e.ua ?? '', e.tool.name, e.country ?? ''].some((s) => s.toLowerCase().includes(q))) return false; }
  return true;
}

const LIMIT = 5000;
const facet = (vals: Array<string | null | undefined>, top = 12) => {
  const m = new Map<string, number>();
  for (const v of vals) { const k = v ?? '—'; m.set(k, (m.get(k) ?? 0) + 1); }
  return [...m].sort((a, b) => b[1] - a[1]).slice(0, top).map(([v, n]) => ({ v, n }));
};
const binMs = (b: string) => ({ '1m': 60e3, '5m': 300e3, '1h': 3600e3, '6h': 21600e3 } as Record<string, number>)[b] ?? 300e3;

/** Raw WAF records for a window, newest first (cached like every Insights query). `noWaf`: the gateway has no WAF
 *  log group (CONNECTIVITY=internal leaves the WAF off unless WAF=true). */
export async function edgeEvents(from: Date, to: Date, ip?: string): Promise<{ events: EdgeEvent[]; truncated: boolean; noWaf?: true }> {
  const { aws, s } = getCtx();
  const pre = ip ? ` | filter httpRequest.clientIp = "${ip.replace(/[^0-9a-fA-F.:]/g, '')}"` : '';
  let rows;
  try { rows = await insights(aws, s.wafLogGroup, `fields @timestamp, @message${pre} | sort @timestamp desc | limit ${LIMIT}`, from, to, { limit: LIMIT }); }
  catch (e) {
    if ((e as Error).name === 'ResourceNotFoundException') return { events: [], truncated: false, noWaf: true };
    throw e;
  }
  const events: EdgeEvent[] = [];
  for (const r of rows) { try { events.push(toEdgeEvent(JSON.parse(r['@message']))); } catch { /* not a WAF record */ } }
  return { events, truncated: rows.length >= LIMIT };
}

export const edgeRoutes: Route[] = [
  route('GET', '/edge/query', async (req) => {
    const { s } = getCtx();
    const { from, to } = parseRange(req.query);
    const f: EdgeFilter = Object.fromEntries((['action', 'rule', 'country', 'ip', 'tool', 'kind', 'signed', 'q'] as const).map((k) => [k, q1(req.query, k)]).filter(([, v]) => v)) as EdgeFilter;
    if (f.ip && !isIP(f.ip)) delete f.ip;
    const { events: all, truncated, noWaf } = await edgeEvents(from, to, f.ip);
    const events = all.filter((e) => matches(e, f));
    const bin = binFor(from, to); const w = binMs(bin);
    const series = new Map<number, { t: string; allow: number; count: number; block: number }>();
    for (const e of events) {
      const k = Math.floor(Date.parse(e.ts) / w) * w;
      const p = series.get(k) ?? { t: new Date(k).toISOString(), allow: 0, count: 0, block: 0 };
      if (e.action === 'ALLOW') p.allow++; else if (e.action === 'COUNT') p.count++; else p.block++;
      series.set(k, p);
    }
    const limit = Math.min(Number(q1(req.query, 'limit') ?? 2000), LIMIT);
    return ok({
      source: s.wafLogGroup, total: events.length, scanned: all.length, truncated, ...(noWaf ? { noWaf } : {}),
      facets: {
        action: facet(events.map((e) => e.action)),
        rule: facet(events.flatMap((e) => [e.rule, ...e.counted].filter(Boolean))),
        tool: facet(events.map((e) => e.tool.name)), kind: facet(events.map((e) => e.tool.kind)),
        country: facet(events.map((e) => e.country)), ip: facet(events.map((e) => e.ip), 10),
      },
      bin, series: [...series.values()].sort((a, b) => a.t.localeCompare(b.t)),
      events: events.slice(0, limit),
    });
  }),

  route('GET', '/ip/:ip', async (req, p) => {
    const ip = p.ip;
    if (!isIP(ip)) throw new HttpError(400, 'not_an_ip');
    const { aws, s } = getCtx();
    const { from, to } = parseRange(req.query);
    const [owner, rdns, aws_, edge, gw] = await Promise.all([
      rdap(ip).catch((e: Error) => ({ error: e.message })),
      reverseDns(ip),
      awsRange(ip).catch(() => null),
      edgeEvents(from, to, ip).then((r) => r.events).catch(() => null),
      insights(aws, s.logGroup, `${AUDIT_FIELDS} | filter client_ip = "${ip}" | stats count() as n, count_distinct(email) as users, max(@timestamp) as last by evt`, from, to).catch(() => null),
    ]);
    const traffic = edge && {
      requests: edge.length, first: edge.at(-1)?.ts ?? null, last: edge[0]?.ts ?? null,
      actions: facet(edge.map((e) => e.action)), tools: facet(edge.map((e) => e.tool.name), 6), uas: facet(edge.map((e) => e.ua), 6),
      countries: facet(edge.map((e) => e.country), 4), paths: facet(edge.map((e) => e.path), 10), rules: facet(edge.flatMap((e) => [e.rule, ...e.counted].filter(Boolean)), 6),
      signedIn: edge.some((e) => e.signedIn || e.apiKey),
    };
    const gateway = gw && gw.map((r: Row) => ({ evt: r.evt, n: +r.n, users: +r.users, last: r.last }));
    return ok({ ip, owner, reverseDns: rdns, aws: aws_, traffic, gateway });
  }),
];

/* ---------- who owns an IP ---------- */

interface Owner { name: string | null; org: string | null; network: string | null; range: string | null; country: string | null; registry: string | null; abuse: string | null; type: string | null }
type VCard = [string, Dict, string, unknown][];
const vcardGet = (v: unknown, key: string) => ((v as [string, VCard] | undefined)?.[1] ?? []).find((x) => x[0] === key)?.[3];

const UA = 'claude-gateway-console (RDAP lookup)';
/** Which registry holds an IPv4 address, from IANA's bootstrap file (cached a day). IPv6 asks ARIN, which redirects. */
async function rdapBase(ip: string): Promise<string> {
  if (isIP(ip) !== 4) return 'https://rdap.arin.net/registry/';
  const services = await cached('rdap:bootstrap4', TTL.day, async () => {
    const r = await fetch('https://data.iana.org/rdap/ipv4.json', { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error(`IANA bootstrap ${r.status}`);
    return ((await r.json()) as { services: Array<[string[], string[]]> }).services;
  });
  const n = ipv4(ip);
  let best: { url: string; len: number } | null = null;
  for (const [prefixes, urls] of services) for (const p of prefixes) {
    const [base, len] = p.split('/'); const bits = Number(len);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    if (((ipv4(base) & mask) >>> 0) === ((n & mask) >>> 0) && (!best || bits > best.len)) best = { url: urls.find((u) => u.startsWith('https://')) ?? urls[0], len: bits };
  }
  return best?.url ?? 'https://rdap.arin.net/registry/';
}

/**
 * The organisation behind a block. Registries differ: ARIN names the registrant org; RIPE lists maintainer
 * handles (…-MNT) as registrants next to a kind:"org" entity; APNIC often has only an "<org> administrator"
 * contact group. So: an org entity first, then a contact group without its role suffix, then the remarks.
 */
function orgOf(flat: Dict[], d: Dict): string | null {
  const card = (e: Dict) => Object.fromEntries((((e.vcardArray as [string, VCard] | undefined)?.[1]) ?? []).map((x) => [x[0], x[3]])) as Record<string, unknown>;
  const handleLike = (s: string) => /(^|-)MNT$|^MNT-|^IRT-|^lir-|-RIPE$|-AP$/i.test(s);
  const named = flat.map((e) => ({ e, c: card(e), roles: (e.roles ?? []) as string[] })).filter((x) => typeof x.c.fn === 'string' && !handleLike(String(x.c.fn)) && !x.roles.includes('abuse'));
  const org = named.find((x) => x.c.kind === 'org' && x.roles.includes('registrant')) ?? named.find((x) => x.c.kind === 'org');
  if (org) return String(org.c.fn);
  const reg = named.find((x) => x.roles.includes('registrant'));
  if (reg) return String(reg.c.fn);
  const group = named.find((x) => x.roles.some((r) => r === 'administrative' || r === 'technical'));
  if (group) return String(group.c.fn).replace(/\s+(administrator|hostmaster|noc|admin)$/i, '').trim();
  const remark = ((d.remarks ?? []) as Array<{ description?: string[] }>)[0]?.description?.[0];
  return remark ?? null;
}

/** RDAP (the registries' JSON WHOIS), straight from the registry that holds the address. Cached a day. */
export async function rdap(ip: string): Promise<Owner> {
  return cached(`rdap:${ip}`, TTL.day, async () => {
    const base = await rdapBase(ip);
    const r = await fetch(`${base.replace(/\/?$/, '/')}ip/${encodeURIComponent(ip)}`, { headers: { accept: 'application/rdap+json', 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(6000) });
    if (!r.ok) throw new Error(`RDAP ${r.status}`);
    const d = (await r.json()) as Dict;
    const entities = (d.entities ?? []) as Array<Dict>;
    const flat: Dict[] = []; const walk = (es: Dict[]) => { for (const e of es) { flat.push(e); walk((e.entities ?? []) as Dict[]); } }; walk(entities);
    const withRole = (role: string) => flat.find((e) => ((e.roles ?? []) as string[]).includes(role));
    const abuseE = withRole('abuse');
    const cidr = ((d.cidr0_cidrs ?? []) as Array<{ v4prefix?: string; v6prefix?: string; length: number }>)[0];
    return {
      name: (d.name as string) ?? null, org: orgOf(flat, d),
      network: (d.handle as string) ?? null, range: cidr ? `${cidr.v4prefix ?? cidr.v6prefix}/${cidr.length}` : d.startAddress ? `${d.startAddress} – ${d.endAddress}` : null,
      country: (d.country as string) ?? null, registry: ((d.port43 as string) ?? '').replace(/^whois\./, '') || null,
      abuse: abuseE ? ((vcardGet(abuseE.vcardArray, 'email') as string | undefined) ?? null) : null, type: (d.type as string) ?? null,
    };
  });
}

/** Reverse DNS, and whether the name resolves back to the same IP (forward-confirmed, e.g. a real Googlebot). */
export async function reverseDns(ip: string): Promise<{ name: string | null; confirmed: boolean }> {
  return cached(`rdns:${ip}`, TTL.day, async () => {
    try {
      const names = await dns.reverse(ip);
      const name = names[0] ?? null;
      if (!name) return { name: null, confirmed: false };
      const back = await (isIP(ip) === 6 ? dns.resolve6(name) : dns.resolve4(name)).catch(() => [] as string[]);
      return { name, confirmed: back.includes(ip) };
    } catch { return { name: null, confirmed: false }; }
  });
}

/** Whether the IP is in AWS's published ranges (service + region), from ip-ranges.json (cached a day). */
export async function awsRange(ip: string): Promise<{ service: string; region: string; prefix: string } | null> {
  if (isIP(ip) !== 4) return null;
  const list = await cached('aws:ip-ranges', TTL.day, async () => {
    const r = await fetch('https://ip-ranges.amazonaws.com/ip-ranges.json', { signal: AbortSignal.timeout(8000) });
    const d = (await r.json()) as { prefixes: Array<{ ip_prefix: string; service: string; region: string }> };
    return d.prefixes;
  });
  const n = ipv4(ip);
  let best: { service: string; region: string; prefix: string; len: number } | null = null;
  for (const p of list) {
    const [base, len] = p.ip_prefix.split('/'); const bits = Number(len);
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    if (((ipv4(base) & mask) >>> 0) === ((n & mask) >>> 0) && (!best || bits > best.len || (bits === best.len && best.service === 'AMAZON'))) best = { service: p.service, region: p.region, prefix: p.ip_prefix, len: bits };
  }
  return best && { service: best.service, region: best.region, prefix: best.prefix };
}
const ipv4 = (s: string) => s.split('.').reduce((a, o) => ((a << 8) + Number(o)) >>> 0, 0);

