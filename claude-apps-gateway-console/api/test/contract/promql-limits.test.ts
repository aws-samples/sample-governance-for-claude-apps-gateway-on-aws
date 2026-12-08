// CloudWatch PromQL limits (docs "PromQL limits and restrictions", read 2026-11-05): 30 queries running at once per
// account (429 past that), 300 a second (422), 500 series per answer (cut, with a warning, still HTTP 200).
// A 30-day view started 31 queries at once, a 429 failed the page, and a cut answer silently left people out. Cut
// answers are now asked again in parts (core/telemetry.ts; accuracy/telemetry-everyone.test.ts); only a part that
// can't be split any further is still reported as cut.
import { describe, expect, it } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get } from '../harness/call.js';
import { MAX_IN_FLIGHT, SERIES_CAP } from '../../src/core/promql.js';

const ok = (result: unknown[], warnings?: string[]) => new Response(JSON.stringify({ status: 'success', data: { resultType: 'vector', result }, ...(warnings ? { warnings } : {}) }), { status: 200, headers: { 'content-type': 'application/json' } });
const series = (n: number, at: number, sub = (i: number) => `sub-${i}`) => Array.from({ length: n }, (_, i) => ({ metric: { '@resource.user.email': `p${i}@example.com`, '@resource.enduser.sub': sub(i), model: 'm' }, value: [at, '1'] }));

describe('PromQL within CloudWatch\'s limits', () => {
  it(`never more than ${MAX_IN_FLIGHT} queries in flight from one instance (a 30-day usage view asks dozens)`, async () => {
    let now = 0, peak = 0, asked = 0;
    installHarness({ fetch: { prom: () => { asked++; now++; peak = Math.max(peak, now); return new Promise<Response>((r) => setTimeout(() => { now--; r(ok([])); }, 5)); } } });
    const r = await get('/usage/by-user', { range: '30d' });
    expect(r.status).toBe(200);
    expect(asked).toBeGreaterThanOrEqual(20); // 4 lists × (five 7-day reads + today)
    expect(peak).toBeLessThanOrEqual(MAX_IN_FLIGHT);
  });
  it('a 429 (too many at once) is retried instead of failing the page', async () => {
    let n = 0;
    installHarness({ fetch: { prom: () => (++n % 3 === 1 ? new Response(JSON.stringify({ status: 'error', error: 'TooManyRequests' }), { status: 429 }) : ok([])) } });
    const r = await get('/usage/by-user', { range: '24h' });
    expect(r.status).toBe(200);
    expect(r.body).not.toHaveProperty('error');
  });
  it('an answer still cut at 500 series in a part that can\'t be split: the response says so, so the page can say some people are missing', async () => {
    // Subs of another shape all land in the one "rest" part, which can't be split by sub.
    const cut = ['results truncated due to series limit (500).'];
    installHarness({ fetch: { prom: (url) => {
      const q = url.searchParams.get('query') ?? '';
      const at = Number(url.searchParams.get('time') ?? url.searchParams.get('end'));
      return q.includes('=~"') ? ok([]) : ok(series(SERIES_CAP, at, (i) => `auth0|${i}`), cut);
    } } });
    const r = await get('/usage/by-user', { range: '24h' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ telemetryCapped: { seriesLimit: 500 } });
    expect((r.body as { telemetryCapped: { queries: number } }).telemetryCapped.queries).toBeGreaterThanOrEqual(1);
  });
  it('an answer under the cap carries no such flag', async () => {
    installHarness({ fetch: { prom: (url) => ok(series(12, Number(url.searchParams.get('time') ?? url.searchParams.get('end')))) } });
    const r = await get('/usage/by-user', { range: '24h' });
    expect(r.body).not.toHaveProperty('telemetryCapped');
  });
});
