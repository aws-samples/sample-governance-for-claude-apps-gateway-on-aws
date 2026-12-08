// One person's activity is for the admin only (agreed 2026-12-01). Viewers keep totals (People,
// Usage's top people, Spend limits) and a person's status, spend caps and policy; their activity, usage and events
// aren't read for a viewer, Logs comes without the person, and a search by person is refused.
import { beforeEach, describe, expect, it } from 'vitest';
import { installHarness } from '../harness/setup.js';
import { get, slugToRequest } from '../harness/call.js';
import { loadMeta } from '../harness/fixtures.js';

type B = Record<string, any>;
const VIEWER = { claims: { email: 'viewer@localhost', 'cognito:groups': ['console-viewers'] } };
const meta = loadMeta();
const asViewer = (path: string, query: Record<string, string> = {}) => get(path, query, VIEWER) as Promise<{ status: number; body: B }>;
const asAdmin = (path: string, query: Record<string, string> = {}) => get(path, query) as Promise<{ status: number; body: B }>;
const personPath = () => slugToRequest('users_sub', meta).path;

beforeEach(() => { installHarness(); });

describe('a person\'s activity is for the admin only', () => {
  it('the person page: the admin gets activity, a viewer gets identity, caps and policy only', async () => {
    const a = await asAdmin(personPath(), slugToRequest('users_sub', meta).query);
    expect(a.status).toBe(200); expect(a.body.activityHidden).toBe(false);
    const v = await asViewer(personPath(), slugToRequest('users_sub', meta).query);
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({ activityHidden: true, timeline: [], byModel: [], denied: [], usage: null });
    expect(v.body.user.sub).toBe(a.body.user.sub);
    expect('spend' in v.body && 'policyIndex' in v.body).toBe(true);
  });
  it('one person\'s usage over time is refused to a viewer', async () => {
    const sub = (await asAdmin(personPath(), slugToRequest('users_sub', meta).query)).body.user.sub;
    expect((await asViewer(`/usage/user/${sub}`)).status).toBe(403);
    expect((await asViewer(`/usage/user/${sub}`)).body.error).toBe('admin_only');
  });
  it('one person\'s requests (with tokens) are refused to a viewer; bad paging is refused to anyone', async () => {
    const sub = (await asAdmin(personPath(), slugToRequest('users_sub', meta).query)).body.user.sub;
    const v = await asViewer(`/users/${sub}/requests`);
    expect(v.status).toBe(403); expect(v.body.error).toBe('admin_only');
    expect((await asAdmin(`/users/${sub}/requests`, { before: 'yesterday' })).status).toBe(400);
    expect((await asAdmin(`/users/${sub}/requests`, { limit: '-1' })).status).toBe(400);
    expect((await asAdmin('/users/not-a-person/requests')).status).toBe(404);
  });
  it('Logs: a viewer\'s lines come without the person, and a search by person is refused', async () => {
    const q = slugToRequest('logs_query', meta).query;
    const a = await asAdmin('/logs/query', q);
    const withPerson = a.body.events.filter((e: B) => e.email || e.sub);
    expect(withPerson.length).toBeGreaterThan(0);                                       // the fixture has people in it
    const v = await asViewer('/logs/query', q);
    expect(v.status).toBe(200); expect(v.body.events).toHaveLength(a.body.events.length);
    expect(v.body.events.filter((e: B) => e.email || e.sub)).toEqual([]);
    for (const path of ['/logs/query', '/logs/facets', '/logs/histogram']) {
      const r = await asViewer(path, { ...q, user: withPerson[0].email ?? withPerson[0].sub });
      expect(r.status, path).toBe(403); expect(r.body.error, path).toBe('admin_only');
    }
  });
  it('Overview\'s recent events come without the person for a viewer', async () => {
    const q = slugToRequest('overview', meta).query;
    const v = await asViewer('/overview', q);
    expect(v.status).toBe(200);
    expect([...(v.body.recent ?? []), ...(v.body.activity ?? [])].filter((e: B) => e.email || e.sub)).toEqual([]);
  });
  it('viewers keep the totals: People, Usage\'s top people, Spend limits', async () => {
    for (const slug of ['users', 'usage_top', 'quotas']) {
      if (!meta.requests[slug]) continue;
      const r = slugToRequest(slug, meta);
      expect((await asViewer(r.path, r.query)).status, slug).toBe(200);
    }
  });
});
