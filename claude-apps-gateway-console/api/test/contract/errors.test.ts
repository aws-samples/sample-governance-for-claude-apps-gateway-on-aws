// L1 error paths: router 404/405, admin API unreachable, Logs Insights failure, out-of-range policy index.
import { describe, it, expect } from 'vitest';
import { dispatch } from '../../src/router.js';
import { installHarness } from '../harness/setup.js';
import { get, TEST_CLAIMS } from '../harness/call.js';

describe('router', () => {
  it('unknown path → 404 not_found', async () => {
    installHarness();
    const res = await get('/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not_found', path: '/nope' });
  });

  it('non-GET → 405 read_only before any route runs', async () => {
    installHarness();
    const res = await dispatch({ method: 'POST', path: '/overview', query: {}, headers: {}, viewerIp: null, claims: TEST_CLAIMS });
    expect(res.status).toBe(405);
    expect(res.body).toMatchObject({ error: 'read_only' });
  });

  it('/policies/9/access-lists → 404 for a policy index that does not exist', async () => {
    installHarness();
    const res = await get('/policies/9/access-lists');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'not_found', message: 'policy' });
  });
});

describe('admin API unreachable (fetch throws)', () => {
  const network = () => installHarness({ fetch: { admin: () => 'network' } });

  it('/quotas → 200 available:false reason network with the mutual-TLS listener hint', async () => {
    network();
    const res = await get('/quotas', { range: '7d' });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, unknown>;
    expect(body.available).toBe(false);
    expect(body.reason).toBe('network');
    expect(String(body.hint)).toMatch(/mutual-TLS listener \(port 8443\)/);
    expect(String(body.message)).toMatch(/fetch failed/);
    expect(body).not.toHaveProperty('limits');
  });

  it('/quotas/effective → 200 available:false reason network, rows []', async () => {
    network();
    const res = await get('/quotas/effective', { range: '7d' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: false, reason: 'network', rows: [] });
  });

  it('/quotas/audit → 200 available:false reason network, rows []', async () => {
    network();
    const res = await get('/quotas/audit', { range: '7d' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: false, reason: 'network', rows: [] });
  });
});

describe('Logs Insights failure', () => {
  it('/monitoring/traffic → 502 with the Insights status in the message', async () => {
    installHarness({ awsOverrides: { 'logs.GetQueryResultsCommand': () => ({ status: 'Failed' }) } });
    const res = await get('/monitoring/traffic', { range: '7d' });
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ error: 'Error', path: '/monitoring/traffic' });
    expect(String((res.body as { message: string }).message)).toMatch(/Logs Insights query Failed/);
  });
});
