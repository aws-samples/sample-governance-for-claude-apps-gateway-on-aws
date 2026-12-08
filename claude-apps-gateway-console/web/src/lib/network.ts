// GET /network/overview: the request path hop by hop, edge (WAF) outcomes, egress and the VPC layout.
import { useApi } from './api';

export type Via = 'endpoint' | 'nat' | 'internet' | 'none';
export interface WafRuleRow {
  name: string; label: string; priority: number; mode: 'block' | 'count' | 'other'; kind: string; stops: string; geo: boolean;
  matched: number | null; ips: number | null; ownMatches: number | null; ownPaths: Array<{ v: string; n: number }>; ownTools: Array<{ v: string; n: number }>;
}
export interface NetworkResp {
  range: { from: string; to: string };
  path: {
    internet: { requests: number; ips: number; countries: number; top: { v: string; n: number } | null } | null;
    waf: { blocked: number; wouldBlock: number; wouldBlockOwn: number; counting: number } | null;
    alb: { scheme?: string; ingress: string[]; listeners: Array<{ port?: number; protocol?: string; sslPolicy?: string; mutualTls?: string }>; targets: Array<{ id?: string; state?: string }>; healthy: number } | null;
    gateway: { refusedBeforeSignIn: number | null; missingToken?: number | null; invalidToken?: number | null; answered?: number | null; rejectedAfterSignIn?: number | null; notAllowed?: number | null; overCap?: number | null; people?: number | null; allow: string[]; drift: number };
    tasks: { running: number; desired: number; modelRequests: number | null; publicIp: boolean; subnets: number };
    upstream?: { errors: number | null; p50: number | null; p95: number | null; models: number | null };
    edge?: { tokenShare: number | null } | null;
  };
  egress: Array<{ service: string; label: string; via: Via }>;
  /** The model upstream (from this deployment's config): Bedrock, Claude Platform on AWS… */
  upstream: { label: string; provider: string; region: string | null; via: Via; count: number } | null;
  signIn: { host: string | null; provider: string | null };
  endpoints: Array<{ service: string; type?: string; state?: string }>;
  nat: number;
  subnets: Array<{ id?: string; cidr?: string; az?: string; tier: string; holds: string[] }>;
  taskIngress: Array<{ port: string; from: string[] }>;
  waf: { name?: string; defaultAction: 'allow' | 'block'; rules: WafRuleRow[] } | null;
  /** Set when the web ACL couldn't be read; waf is then null without meaning there's no WAF. */
  wafError?: string | null;
  edge: { countries: Array<{ v: string; n: number }>; topIps: Array<{ ip: string; n: number; country: string | null; tool: string | null; ours: boolean; blocked: number }>; truncated: boolean; source: string } | null;
  alb: { name?: string; scheme?: string; ipType?: string; state?: string; ingress443: string[]; listeners: Array<{ port?: number; protocol?: string; sslPolicy?: string; mutualTls?: string }> } | null;
  allowlist: { allow: string[]; deny: string[]; trustedProxies: string[]; drift: string[]; viewerIp: string | null; viewerAllowed: boolean | null };
  tls: { issuer?: string; status?: string; notAfter?: string; daysLeft?: number | null; sans?: string[]; renewalEligibility?: string; error?: string };
  vpc: { id?: string; cidr?: string } | null;
  blockPublicAccess: { mode?: string; state?: string; exclusionForVpc: string | null } | null;
}
export interface Focus { from: string; to: string }
const focusParams = (f: Focus | null) => (f ? { from: f.from, to: f.to } : undefined);
export const useNetwork = (focus: Focus | null = null) => useApi<NetworkResp>('/network/overview', focusParams(focus), { refetchInterval: 120_000 });

export interface TimelineResp { range: { from: string; to: string }; bin: string; binMs: number; bins: Array<{ t: string; model: number; refused: number; capped: number }> }
// Time axis for the strip and the Insights charts: ticks sit on round clock times (10 min, 1 h, 3 h, a day…), not on
// every Nth bin, and a tick at UTC midnight shows the date instead of 00:00 so a day change is visible.
const TICK_STEPS = [60e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 2 * 3600e3, 3 * 3600e3, 6 * 3600e3, 12 * 3600e3, 86400e3, 2 * 86400e3, 3 * 86400e3, 7 * 86400e3];
export function timeTicks(starts: string[], binMs: number, max = 8): string[] {
  if (!starts.length) return [];
  const span = Date.parse(starts[starts.length - 1]) + binMs - Date.parse(starts[0]);
  const step = TICK_STEPS.find((s) => s >= binMs && span / s <= max) ?? TICK_STEPS[TICK_STEPS.length - 1];
  return starts.filter((t) => Date.parse(t) % step === 0);
}
export const isMidnight = (iso: string) => iso.slice(11, 16) === '00:00';
export const tickLabel = (iso: string) => (isMidnight(iso) ? iso.slice(5, 10) : iso.slice(11, 16));
/** One bin as text: "10-05 13:00–13:15 UTC" (days: "10-05 UTC"). */
export function binText(iso: string, binMs: number): string {
  if (binMs >= 86400e3) return `${iso.slice(5, 10)} UTC`;
  const end = new Date(Date.parse(iso) + binMs).toISOString();
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}–${end.slice(11, 16)} UTC`;
}
/** "15m" → "15 minutes", "1h" → "hour". */
export const binWords = (lit: string) => ({ '1m': 'minute', '5m': '5 minutes', '15m': '15 minutes', '1h': 'hour', '6h': '6 hours', '1d': 'day' } as Record<string, string>)[lit] ?? lit;

export const useNetworkTimeline = () => useApi<TimelineResp>('/network/timeline', undefined, { refetchInterval: 120_000 });

export type Product = 'cowork' | 'code' | 'desktop' | 'telemetry' | 'console' | 'other';
export interface InsightsResp {
  range: { from: string; to: string }; bin: string; binMs: number;
  edgeCoverage: { since: string | null; partial: boolean; truncated: boolean; available: boolean };
  outcome: { series: Array<{ t: string; answered: number; rejected: number; upstream: number; invalid: number; missing: number }>; totals: { answered: number; rejected: number; upstream: number; invalid: number; missing: number } };
  products: { series: Array<{ t: string } & Record<Product, number>>; totals: Record<Product, number>; desktopChat: number };
  allowedPaths: Array<{ path: string; what: string; from: string | null; requests: number; okShare: number | null }>;
  refusedSources: Array<{ ip: string; refused: number; paths: number; why: string | null; blocked: number; would: number; stopped: number; tool: string | null; yours: boolean; owner: string | null }>;
  reasons: { missing: number; invalid: number; notAllowed: number; overCap: number; fromYourIps: number };
  refusedPaths: Array<{ path: string; n: number; own: number }>;
  notes: string[];
}
export const useNetworkInsights = (focus: Focus | null = null) => useApi<InsightsResp>('/network/insights', focusParams(focus), { refetchInterval: 120_000 });
