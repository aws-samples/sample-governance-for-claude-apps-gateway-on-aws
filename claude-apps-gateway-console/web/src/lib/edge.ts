// Edge requests (the WAF's request log) and "who is this IP" lookups. See api/src/routes/edge.ts.
import { useApi, type Facet } from './api';
import type { Tool, ToolKind } from '@shared/ua';

export type EdgeAction = 'ALLOW' | 'COUNT' | 'BLOCK' | 'CAPTCHA' | 'CHALLENGE';
export interface EdgeEvent {
  ts: string; ip: string; country: string | null; method: string; path: string; query: string | null; host: string | null;
  action: EdgeAction; rule: string | null; counted: string[];
  ua: string | null; tool: Tool; signedIn: boolean; apiKey: boolean;
  ja4: string | null; requestId: string | null; headers: Array<{ name: string; value: string }>;
}
export interface EdgeResp {
  source: string; total: number; scanned: number; truncated: boolean;
  /** The gateway has no WAF, so there is no request log (CONNECTIVITY=internal leaves it off unless WAF=true). */
  noWaf?: boolean;
  facets: Record<'action' | 'rule' | 'tool' | 'kind' | 'country' | 'ip', Facet[]>;
  bin: string; series: Array<{ t: string; allow: number; count: number; block: number }>;
  events: EdgeEvent[];
}
export type EdgeFilters = Partial<Record<'action' | 'rule' | 'country' | 'ip' | 'tool' | 'kind' | 'signed' | 'q' | 'from' | 'to', string>>;
export const useEdge = (f: EdgeFilters, enabled = true) => useApi<EdgeResp>('/edge/query', { ...f, limit: 2000 }, { refetchInterval: false, enabled });

export interface IpIntel {
  ip: string;
  owner: { name: string | null; org: string | null; network: string | null; range: string | null; country: string | null; registry: string | null; abuse: string | null; type: string | null } | { error: string };
  reverseDns: { name: string | null; confirmed: boolean };
  aws: { service: string; region: string; prefix: string } | null;
  traffic: null | {
    requests: number; first: string | null; last: string | null; signedIn: boolean;
    actions: Facet[]; tools: Facet[]; uas: Facet[]; countries: Facet[]; paths: Facet[]; rules: Facet[];
  };
  gateway: Array<{ evt: string; n: number; users: number; last: string }> | null;
}
/** Range-scoped traffic, but the owner lookup itself is cached server-side for a day. */
export const useIpIntel = (ip: string | null | undefined) => useApi<IpIntel>(`/ip/${encodeURIComponent(ip ?? '')}`, undefined, { enabled: !!ip, refetchInterval: false, staleTime: 300_000 });

export const RULE_LABEL: Record<string, string> = {
  AwsIpReputation: 'IP reputation', AwsKnownBadInputs: 'Known bad inputs', AwsAnonymousIp: 'Anonymous IP (VPN, Tor, hosting)',
  UnauthenticatedPerIp: 'Rate limit 300 / 5 min', UnauthenticatedPerIpStrict: 'Rate limit 100 / 5 min', UnknownPath: 'Unknown path', AdminApiAllowlist: 'Admin API (not the Admin Center)',
};
export const ruleLabel = (r: string) => RULE_LABEL[r] ?? r;
export const ACTION_LABEL: Record<string, string> = { ALLOW: 'Allowed', COUNT: 'Would block', BLOCK: 'Blocked', CAPTCHA: 'CAPTCHA', CHALLENGE: 'Challenge' };
export const KIND_LABEL: Record<ToolKind, string> = { ours: 'Our clients', scanner: 'Scanners', crawler: 'Crawlers and bots', library: 'Scripts and libraries', browser: 'Browsers (claimed)', unknown: 'Unknown' };

let names: Intl.DisplayNames | null = null;
export const countryName = (cc: string | null | undefined) => {
  if (!cc || !/^[A-Z]{2}$/.test(cc)) return cc ?? 'Unknown';
  try { names ??= new Intl.DisplayNames(['en'], { type: 'region' }); return names.of(cc) ?? cc; } catch { return cc; }
};
