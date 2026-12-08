// Deterministic synthetic audit log (the gateway's one-JSON-object-per-line stream) plus ground truth derived
// from it by plain reductions. L2 tests feed `events` to the Insights evaluator and compare route output with
// `truth`, so an assertion failure means the route's query/aggregation disagrees with the settled definitions.
//
// Settled definitions encoded here (see context.json): requests = inference & path=/v1/messages; errors = status>=400;
// 5xx = status>=500; blocked = 429; count_tokens (path /v1/messages/count_tokens, 501) is NOT a request;
// latencies = ms of inference /v1/messages with status<400 and ms>0; activeUsers = distinct sub over ALL events.

/** One audit line as the gateway logs it: absent fields are omitted (never null). */
export interface AuditLine {
  ts: string;
  '@timestamp': string;
  evt: string;
  request_id?: string;
  sub?: string;
  email?: string;
  path?: string;
  model?: string;
  upstream?: string;
  status?: number;
  ms?: number;
  client_ip?: string;
  reason?: string;
  result?: string;
  sha256?: string;
  policy_index?: number;
  ttl_hours?: number;
  cap_cents?: number;
  period?: string;
}

export interface ModelTruth { ok: number; errors: number; n: number; /** every ms value present on the group's rows */ ms: number[] }
export interface UserModelTruth { requests: number; errors: number; ms: number[] }
export interface UserTruth { requests: number; errors: number; sessions: number; bootstraps: number; lastSeenIso: string; byModel: Record<string, UserModelTruth> }
export interface Truth {
  requests: number; errors: number; c5xx: number; c429: number; c4xxOther: number;
  byStatus: Record<string, number>;
  countTokens: number;
  byModel: Record<string, ModelTruth>;
  byUser: Record<string, UserTruth>;
  deniedByReason: Record<string, number>;
  deniedByPath: Record<string, number>;
  sessions: number; refreshes: number; bootstraps: number; activeUsers: number;
  latencies: number[];
  perDayRequests: Record<string, number>;
  perHourRequests: Record<string, number>;
  eventCounts: Record<string, number>;
  users: Array<{ sub: string; email: string }>;
}

export const MODELS = ['claude-opus-5-5', 'claude-opus-5', 'claude-fable-5', 'claude-haiku-4-5'] as const;
export const REJECTED = '(rejected)';
export const INFERENCE_PATH = '/v1/messages', COUNT_TOKENS_PATH = '/v1/messages/count_tokens';

/** 'YYYY-MM-DD HH:MM:SS.mmm' in UTC, the way Logs Insights renders @timestamp. */
export const insightsTs = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
export const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const hourKey = (ms: number) => insightsTs(Math.floor(ms / 3600e3) * 3600e3);
export const midnightOf = (ms: number) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); };

/** Small deterministic LCG (Numerical Recipes constants) → floats in [0,1). */
export function lcg(seed: number) {
  let s = (seed >>> 0) || 1;
  const next = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  return { next, int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] };
}

export const isRequest = (e: AuditLine) => e.evt === 'inference' && e.path === INFERENCE_PATH;

export interface GenLogOptions { users?: number; days?: number; seed?: number; now: number }

export function genLog({ users = 3, days = 7, seed = 42, now }: GenLogOptions): { events: AuditLine[]; truth: Truth } {
  const rnd = lcg(seed);
  const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');
  const dir = Array.from({ length: users }, (_, i) => ({ sub: `${hex(0x9478b418 + i, 8)}-0000-7000-8000-${hex(0xfb96981cad0a + i, 12)}`, email: `user${i + 1}@example.test` }));
  const activeUsers = dir.slice(0, Math.max(0, users - 1)); // the last user never signs in and never appears in the log
  const from = now - days * 86400e3;
  let reqCounter = 0;
  const rid = () => `${hex(0xecf465c2 + reqCounter, 8)}-1843-4db4-9fee-${hex(0x942020a51ac9 + reqCounter++, 12)}`;
  const events: AuditLine[] = [];
  const push = (ms: number, e: Omit<AuditLine, 'ts' | '@timestamp'>) => { events.push({ ts: new Date(ms).toISOString(), '@timestamp': insightsTs(ms), ...e }); };
  // Random instant inside day d (0 = most recent), kept ≥ 60 s away from the range edges.
  const inDay = (d: number) => { const end = now - d * 86400e3, start = end - 86400e3; return Math.min(now - 60_000, Math.max(from + 60_000, start + Math.floor(rnd.next() * 86400e3))); };
  const ms4 = (lo: number, hi: number) => Math.round((lo + rnd.next() * (hi - lo)) * 1e4) / 1e4;
  const pickModel = () => { const r = rnd.next(); return r < 0.55 ? MODELS[0] : r < 0.8 ? MODELS[1] : r < 0.95 ? MODELS[2] : MODELS[3]; };
  const ip = () => `10.${rnd.int(0, 3)}.${rnd.int(0, 255)}.${rnd.int(1, 254)}`;

  const inference = (ms: number, u: { sub: string; email: string }, status: number) => {
    const base = { evt: 'inference', request_id: rid(), sub: u.sub, email: u.email, path: INFERENCE_PATH, client_ip: ip() };
    if (status === 400) push(ms, { ...base, status, ms: rnd.int(0, 20) }); // rejected before routing: no model, no upstream
    else if (status === 403 || status === 429) push(ms, { ...base, model: pickModel(), status, ms: rnd.int(1, 40) });
    else if (status >= 500) push(ms, { ...base, model: pickModel(), upstream: 'bedrock', status, ms: ms4(1000, 30000) });
    else push(ms, { ...base, model: pickModel(), upstream: 'bedrock', status, ms: rnd.next() < 0.04 ? 0 : ms4(300, 12000) });
  };
  const drawStatus = () => { const r = rnd.next(); return r < 0.8 ? 200 : r < 0.85 ? 400 : r < 0.88 ? 403 : r < 0.93 ? 429 : r < 0.97 ? 500 : 502; };

  for (let d = 0; d < days; d++) {
    push(inDay(d), { evt: 'config.load', sha256: hex(0xabcdef + d, 64) });
    for (let i = 0, n = rnd.int(3, 6); i < n; i++) push(inDay(d), { evt: 'auth.denied', request_id: rid(), path: rnd.pick(['/api/hello', '/user/bootstrap', INFERENCE_PATH]), reason: rnd.next() < 0.6 ? 'missing_token' : rnd.next() < 0.7 ? 'invalid_token' : 'expired', client_ip: ip() });
    for (const u of activeUsers) {
      push(inDay(d), { evt: 'session.mint', request_id: rid(), sub: u.sub, email: u.email, result: 'success', ttl_hours: 1, client_ip: ip() });
      for (let i = 0, n = rnd.int(1, 3); i < n; i++) push(inDay(d), { evt: 'session.refresh', request_id: rid(), sub: u.sub, email: u.email, result: 'success', client_ip: ip() });
      for (let i = 0, n = rnd.int(3, 8); i < n; i++) push(inDay(d), { evt: 'desktop_bootstrap.serve', request_id: rid(), sub: u.sub, email: u.email, policy_index: 0 });
      for (let i = 0, n = rnd.int(20, 40); i < n; i++) inference(inDay(d), u, drawStatus());
      for (let i = 0, n = rnd.int(3, 8); i < n; i++) push(inDay(d), { evt: 'inference', request_id: rid(), sub: u.sub, email: u.email, path: COUNT_TOKENS_PATH, model: pickModel(), upstream: 'bedrock', status: 501, ms: rnd.int(1, 30), client_ip: ip() });
    }
    if (activeUsers.length) push(inDay(d), { evt: 'spend.blocked', request_id: rid(), sub: activeUsers[0].sub, email: activeUsers[0].email, cap_cents: 5000, period: 'monthly' });
  }
  if (activeUsers.length) {
    const u = activeUsers[0];
    // UTC day boundary: one request in the last millisecond-second of day D−1 and one at exactly 00:00:00.000 of day D (D = day of now−2d).
    const mid = midnightOf(now - 2 * 86400e3);
    inference(mid - 1000, u, 200); inference(mid, u, 200);
    // Guaranteed traffic inside /monitoring/rpm's 40-minute window.
    inference(now - 5 * 60_000, u, 200); inference(now - 25 * 60_000 - 30_000, u, 200);
  }
  events.sort((a, b) => a.ts.localeCompare(b.ts));
  return { events, truth: computeTruth(events, dir) };
}

/** Ground truth by direct reduction over the lines (no query language involved). */
export function computeTruth(events: AuditLine[], users: Array<{ sub: string; email: string }>): Truth {
  const t: Truth = { requests: 0, errors: 0, c5xx: 0, c429: 0, c4xxOther: 0, byStatus: {}, countTokens: 0, byModel: {}, byUser: {}, deniedByReason: {}, deniedByPath: {}, sessions: 0, refreshes: 0, bootstraps: 0, activeUsers: 0, latencies: [], perDayRequests: {}, perHourRequests: {}, eventCounts: {}, users };
  const inc = (m: Record<string, number>, k: string, by = 1) => { m[k] = (m[k] ?? 0) + by; };
  const subs = new Set<string>();
  for (const e of events) {
    inc(t.eventCounts, e.evt);
    if (e.sub) {
      subs.add(e.sub);
      const u = (t.byUser[e.sub] ??= { requests: 0, errors: 0, sessions: 0, bootstraps: 0, lastSeenIso: e.ts, byModel: {} });
      if (e.ts > u.lastSeenIso) u.lastSeenIso = e.ts;
      if (e.evt === 'session.mint') u.sessions++;
      if (e.evt === 'desktop_bootstrap.serve') u.bootstraps++;
    }
    if (e.evt === 'session.mint') t.sessions++;
    if (e.evt === 'session.refresh') t.refreshes++;
    if (e.evt === 'desktop_bootstrap.serve') t.bootstraps++;
    if (e.evt === 'auth.denied') { inc(t.deniedByReason, e.reason ?? ''); if (e.path) inc(t.deniedByPath, e.path); }
    if (e.evt === 'inference' && e.path === COUNT_TOKENS_PATH) t.countTokens++;
    if (!isRequest(e)) continue;
    const ms = new Date(e.ts).getTime(), status = e.status ?? 0, err = status >= 400;
    t.requests++;
    if (err) t.errors++;
    if (status >= 500) t.c5xx++; else if (status === 429) t.c429++; else if (err) t.c4xxOther++;
    inc(t.byStatus, String(status));
    inc(t.perDayRequests, dayKey(ms)); inc(t.perHourRequests, hourKey(ms));
    if (!err && (e.ms ?? 0) > 0) t.latencies.push(e.ms!);
    const mk = e.model ?? REJECTED;
    const m = (t.byModel[mk] ??= { ok: 0, errors: 0, n: 0, ms: [] });
    m.n++; if (err) m.errors++; else m.ok++; if (e.ms !== undefined) m.ms.push(e.ms);
    if (e.sub) {
      const u = t.byUser[e.sub];
      u.requests++; if (err) u.errors++;
      const um = (u.byModel[mk] ??= { requests: 0, errors: 0, ms: [] });
      um.requests++; if (err) um.errors++; if (e.ms !== undefined) um.ms.push(e.ms);
    }
  }
  t.activeUsers = subs.size;
  return t;
}
