// Platform › Insights, the API: status before the gateway stack has the client-events log
// group, status once events arrive, the org-wide summary, and a person's sessions and activity (admin only).
import { beforeEach, describe, expect, it } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get, slugToRequest } from '../harness/call.js';
import { loadMeta } from '../harness/fixtures.js';
type B = Record<string, any>;
const VIEWER = { claims: { email: 'viewer@localhost', 'cognito:groups': ['console-viewers'] } };
const meta = loadMeta();
const GROUP = '/claude-gateway/client-events';
const missing = () => { throw Object.assign(new Error('The specified log group does not exist.'), { name: 'ResourceNotFoundException' }); };
/** Answers for queries on the client-events group; everything else from the recorded fixtures. */
function withEvents(answer: (q: string) => Array<Record<string, string | undefined>>) {
  const groups = new Map<string, string>();
  return installHarness({
    awsOverrides: { 'logs.StartQueryCommand': (input: any) => { if (input.logGroupName === GROUP) { const id = `ev${groups.size}`; groups.set(id, input.queryString); return { queryId: id }; } return undefined; },
      'logs.GetQueryResultsCommand': (input: any) => { const qs = groups.get(input.queryId); if (qs === undefined) return undefined; return { status: 'Complete', results: answer(qs).map((r) => Object.entries(r).map(([field, value]) => ({ field, value }))) }; } },
  });
}
const sub = () => slugToRequest('users_sub', meta).path.split('/').pop()!;
describe('GET /insights/status', () => {
  beforeEach(() => { installHarness({ awsOverrides: { 'logs.StartQueryCommand': (input: any) => (input.logGroupName === GROUP ? missing() : undefined) } }); });
  it('before the gateway stack has the pipeline: storage not ready, nothing editable, every insight waiting on it', async () => {
    const r = await get('/insights/status') as { status: number; body: B };
    expect(r.status).toBe(200);
    expect(r.body.storage).toMatchObject({ ready: false, logGroup: GROUP, reason: expect.stringMatching(/doesn't exist yet/) });
    expect(r.body.editable).toBe(false);
    expect(r.body.saved.values).toMatchObject({ events: false, desktopEvents: 'error' });
    expect(r.body.settings.events.state).toBe('off');
    expect(r.body.insights.sessions).toEqual({ ready: false, missing: ['events'] });
    expect(r.body.insights.clients).toEqual({ ready: false, missing: ['events', 'clientNames'] });
  });
  it('a viewer reads the status too, and is told only the admin changes it', async () => {
    const r = await get('/insights/status', {}, VIEWER) as { status: number; body: B };
    expect(r.status).toBe(200);
    expect(r.body.editable).toBe(false);
  });
});
describe('with the pipeline in place', () => {
  it('status counts the last 24 hours by event; summary aggregates clients, tools and errors', async () => {
    withEvents((q) => {
      // withClient counts model requests that name their client, not every event that does
      if (q.startsWith('stats count() as total')) { expect(q).toContain('sum(attributes.event.name = "api_request" and ispresent(attributes.app.entrypoint)) as withClient'); }
      if (q.startsWith('stats count() as total')) return [{ total: '42', people: '3', last: '2026-12-01 18:00:00.000', api_request: '20', api_error: '1', tool_result: '15', tool_decision: '4', user_prompt: '2', withClient: '18', withRepo: '0', desktop: '0' }];
      if (/tool_result" \| stats/.test(q)) return [{ 'attributes.tool_name': 'Read', uses: '10', failures: '1', p50: '4', p95: '30' }];
      if (/tool_decision" and attributes.decision = "reject"/.test(q)) return [{ 'attributes.tool_name': 'Read', rejected: '2' }];
      if (/api_request" \| stats count\(\) as requests/.test(q)) return [{ 'attributes.app.entrypoint': 'cli', 'attributes.app.version': '2.1.321', requests: '18', people: '3', t50: '420', t95: '1900', d50: '2100' }, { requests: '2', people: '1' }];
      if (/api_error" \| stats/.test(q)) return [{ 'attributes.error': 'Overloaded', 'attributes.status_code': '529', n: '1', people: '1' }];
      return [];
    });
    const st = (await get('/insights/status')).body as B;
    expect(st.storage.ready).toBe(true);
    expect(st.arriving).toMatchObject({ total: 42, people: 3, byEvent: { api_request: 20, tool_result: 15 }, withClient: 18, last: '2026-12-01T18:00:00.000Z' });
    const sum = (await get('/insights/summary', { range: '24h' })).body as B;
    expect(sum).toMatchObject({ available: true, requests: 20, withClient: 18 });
    expect(sum.tools).toEqual([{ tool: 'Read', uses: 10, failures: 1, p50Ms: 4, p95Ms: 30, rejected: 2 }]);
    expect(sum.clients[0]).toMatchObject({ entrypoint: 'cli', version: '2.1.321', requests: 18, ttftP50: 420 });
    expect(sum.errors).toEqual([{ error: 'Overloaded', status: '529', count: 1, people: 1 }]);
  });
  it('a person\'s sessions and activity: admin only, filtered to that person, paged', async () => {
    const seenQueries: string[] = [];
    withEvents((q) => {
      seenQueries.push(q);
      if (q.includes('stats min(@timestamp) as start')) return [
        { 'attributes.session.id': 's-2', start: '2026-12-01 17:00:00.000', end: '2026-12-01 17:30:00.000', entrypoint: 'cli', version: '2.1.321', prompts: '3', requests: '9', errors: '0', tools: '12', toolFailures: '1', inputTokens: '900', outputTokens: '400', cacheReadTokens: '5000', cacheCreationTokens: '0', costUsd: '0.12', ttftP50: '450' },
      ];
      if (q.includes('stats count() as n by attributes.session.id, attributes.model')) return [{ 'attributes.session.id': 's-2', 'attributes.model': 'claude-haiku-4-5', n: '9' }];
      return [];
    });
    const s = sub();
    const viewer = await get(`/users/${s}/sessions`, {}, VIEWER) as { status: number; body: B };
    expect(viewer.status).toBe(403);
    expect((await get(`/users/${s}/activity`, {}, VIEWER)).status).toBe(403);
    const r = (await get(`/users/${s}/sessions`, { range: '24h' })).body as B;
    expect(r).toMatchObject({ available: true, next: null });
    expect(r.sessions[0]).toMatchObject({ sessionId: 's-2', entrypoint: 'cli', prompts: 3, requests: 9, tools: 12, toolFailures: 1, costUsd: 0.12, models: ['claude-haiku-4-5'], ttftP50: 450, end: '2026-12-01T17:30:00.000Z' });
    // Every query names this person (by sub) and nobody else.
    const personQs = seenQueries.filter((q) => q.includes('stats min(@timestamp) as start'));
    expect(personQs[0]).toContain(`attributes.user.id = "${s}"`);
    expect((await get(`/users/${s}/sessions`, { before: 'soon' })).status).toBe(400);
  });
  it('a person\'s pages say "not available" (not an error) before the pipeline exists', async () => {
    installHarness({ awsOverrides: { 'logs.StartQueryCommand': (input: any) => (input.logGroupName === GROUP ? missing() : undefined) } });
    const s = sub();
    expect((await get(`/users/${s}/sessions`)).body).toMatchObject({ available: false, sessions: [] });
    expect((await get(`/users/${s}/activity`)).body).toMatchObject({ available: false, tools: [] });
    expect((await get('/insights/summary')).body).toMatchObject({ available: false });
  });
});
