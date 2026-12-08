// Person page overview stats come from the People list's activity rollup. Found on the deployed console: while that
// list was still loading the page showed "0 requests" (a made-up zero). It shows a placeholder until the list answers,
// "—" if it failed, and the person's real counts once loaded.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Routes, Route } from 'react-router-dom';
import type { PersonRequestsResp, UserDetailResp, UsersResp } from '@/lib/api';
import { Person } from '@/pages/access/Person';
import { q, qError, renderWithProviders, useApiByPath } from '../utils';
import detail from '../../../api/test/fixtures/responses/users_sub.json';
import users from '../../../api/test/fixtures/responses/users.json';
import config from '../../../api/test/fixtures/responses/config.json';
import quotas from '../../../api/test/fixtures/responses/quotas.json';
import clients from '../../../api/test/fixtures/responses/usage_clients.json';
import usage from '../../../api/test/fixtures/responses/usage_user_sub.json';
import { fmtInt } from '@/lib/format';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useUserDetail: vi.fn(), useUsageUser: vi.fn(), useUsageClients: vi.fn(), useUsers: vi.fn(), useQuotas: vi.fn(), usePersonRequests: vi.fn() }));
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<typeof import('@/lib/api')>()), ...m }));
vi.mock('@/lib/groups', async (orig) => ({ ...(await orig<typeof import('@/lib/groups')>()), useGroups: () => q({ groups: [], groupLimitMode: 'min' }) }));
vi.mock('@/lib/onboarding', async (orig) => ({ ...(await orig<typeof import('@/lib/onboarding')>()), useOnboarding: () => q(undefined) }));
// Insights (client events): not loaded unless a test sets them.
const ins = vi.hoisted(() => ({ status: undefined as unknown, sessions: undefined as unknown, activity: undefined as unknown }));
vi.mock('@/lib/insights', async (orig) => ({ ...(await orig<typeof import('@/lib/insights')>()), useInsightStatus: () => q(ins.status), usePersonSessions: () => q(ins.sessions), usePersonActivity: () => q(ins.activity) }));

const d = detail as unknown as UserDetailResp;
const noRequests: PersonRequestsResp = { requests: [], next: null, tokens: { on: true } };
const sub = d.user.sub;
const withoutActivity = { ...d, user: { ...d.user, activity: null } } as unknown as UserDetailResp;
const listRow = (users as unknown as UsersResp).users.find((u) => u.sub === sub);
const render = () => renderWithProviders(<Routes><Route path="/access/people/:sub" element={<Person />} /></Routes>, { route: `/access/people/${sub}?range=7d` });
/** The Stat tile whose kicker is exactly `label`. */
const stat = (label: string) => screen.getAllByText(label).find((el) => el.classList.contains('kicker'))!.parentElement!;

describe('Person · overview stats', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(useApiByPath({ '/config': q(config) }));
    m.useUserDetail.mockReturnValue(q(withoutActivity));
    m.useUsageUser.mockReturnValue(q(usage));
    m.useUsageClients.mockReturnValue(q(clients));
    m.useQuotas.mockReturnValue(q(quotas));
    m.usePersonRequests.mockReturnValue(q(noRequests));
  });
  test('People list still loading: placeholders, never "0"', () => {
    m.useUsers.mockReturnValue(q(undefined, { isLoading: true }));
    render();
    const box = stat('Requests');
    expect(within(box).queryByText('0')).not.toBeInTheDocument();
    expect(box.querySelector('.skel')).not.toBeNull();
  });
  test('People list failed: "—", not "0"', () => {
    m.useUsers.mockReturnValue(qError('boom'));
    render();
    expect(within(stat('Requests')).getByText('—')).toBeInTheDocument();
  });
  test('loaded: the person\'s own counts from the list (same range, same query as People)', () => {
    m.useUsers.mockReturnValue(q(users as unknown as UsersResp));
    render();
    expect(within(stat('Requests')).getByText(fmtInt(listRow?.activity?.requests ?? 0))).toBeInTheDocument();
  });
});

// One definition of suspended (@shared/access): the pill and the callout follow the API's `access`, so a person
// whose sign-in was turned off outside the console never reads as plainly "Suspended" while requests still work.
describe('Person · access states', () => {
  const as = (access: string, extra: Record<string, unknown> = {}) => ({ ...d, user: { ...d.user, enabled: access === 'drift', access, offboarding: null, ...extra } }) as unknown as UserDetailResp;
  const rec = { state: 'suspended', reason: null, note: null, suspendedAt: '2026-10-01T00:00:00Z', suspendedBy: 'admin@example.com', removedAt: null, removedBy: null, unfinished: [], history: [] };
  beforeEach(() => {
    m.useApi.mockImplementation(useApiByPath({ '/config': q(config) }));
    m.useUsageUser.mockReturnValue(q(usage));
    m.useUsageClients.mockReturnValue(q(clients));
    m.useQuotas.mockReturnValue(q(quotas));
    m.usePersonRequests.mockReturnValue(q(noRequests));
    m.useUsers.mockReturnValue(q(users as unknown as UsersResp));
  });
  test('sign-in off outside the Admin Center: says requests are not blocked, and how to finish', () => {
    m.useUserDetail.mockReturnValue(q(as('signin_off')));
    render();
    expect(screen.getAllByText('Sign-in off · requests not blocked').length).toBeGreaterThan(0);
    expect(screen.getByRole('region', { name: 'Offboarding' })).toHaveTextContent('Finish suspending');
  });
  test('suspension not finished: its own label and the way to finish it', () => {
    m.useUserDetail.mockReturnValue(q(as('suspend_incomplete', { offboarding: rec })));
    render();
    expect(screen.getByText('Suspended · not finished')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Offboarding' })).toHaveTextContent(/isn't \$0/);
  });
  test('drift: the record says suspended but sign-in is back on', () => {
    m.useUserDetail.mockReturnValue(q(as('drift', { offboarding: rec })));
    render();
    expect(screen.getByText('Suspended · sign-in back on')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Offboarding' })).toHaveTextContent(/turned back on outside the Admin Center/);
  });
  test('suspended: plain "Suspended"', () => {
    m.useUserDetail.mockReturnValue(q(as('suspended', { offboarding: rec })));
    render();
    expect(screen.getByText('Suspended')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Offboarding' })).toHaveTextContent('Claude requests are blocked');
  });
});

// A person's activity is for the admin only: a viewer sees who they are, their spend caps and
// their policy, and a note; no activity, usage or devices (the API doesn't send them to a viewer either).
const role = vi.hoisted(() => ({ admin: true }));
vi.mock('@/lib/access', async (orig) => ({ ...(await orig<typeof import('@/lib/access')>()), useIsAdmin: () => role.admin }));
describe('Person · viewers', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(useApiByPath({ '/config': q(config) }));
    m.useUsageUser.mockReturnValue(q(usage));
    m.useUsageClients.mockReturnValue(q(clients));
    m.useQuotas.mockReturnValue(q(quotas));
    m.usePersonRequests.mockReturnValue(q(noRequests));
    m.useUsers.mockReturnValue(q(users));
  });
  test('the admin sees activity, usage and devices', () => {
    role.admin = true;
    m.useUserDetail.mockReturnValue(q({ ...d, activityHidden: false }));
    render();
    for (const t of ['Activity', 'Usage & spend', 'Devices & clients']) expect(screen.getAllByText(t).length).toBeGreaterThan(0);
  });
  test('a viewer sees identity, spend caps and policy, and why the rest is missing', () => {
    role.admin = false;
    m.useUserDetail.mockReturnValue(q({ ...d, activityHidden: true, timeline: [], byModel: [], denied: [], usage: null }));
    m.usePersonRequests.mockClear();
    render();
    expect(screen.getByText('Activity, usage and devices are visible to the admin only.')).toBeTruthy();
    expect(screen.getAllByText('Spend caps').length).toBeGreaterThan(0);
    for (const t of ['Usage & spend', 'Devices & clients', 'Recent events', 'Latency by model', 'Performance']) expect(screen.queryByText(t)).toBeNull();
    expect(screen.queryByRole('table', { name: 'Requests, newest first' })).toBeNull();
    expect(m.usePersonRequests).not.toHaveBeenCalled();
    expect(screen.queryByText('Desktop fetches')).toBeNull();
    expect(screen.queryByRole('link', { name: /All events in Logs/ })).toBeNull();
    role.admin = true;
  });
});

// Activity lists the person's requests, 50 a page, with the tokens of each from Bedrock's
// invocation log; Performance has latency by model.
describe('Person · requests and performance', () => {
  const page: PersonRequestsResp = {
    next: '1796144400000', tokens: { on: true },
    requests: [
      { ts: '2026-12-01T17:16:19.991Z', requestId: 'a559e346-1e86-4e7d-a186-3948efc2034b', upstreamRequestId: 'b-1', model: 'claude-haiku-4-5', upstream: 'bedrock', path: '/v1/messages', status: 200, ms: 1515,
        tokens: { input: 14, output: 4, cacheRead: 6271, cacheWrite: 0 }, tokensState: 'ok', profile: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', inferenceRegion: 'us-east-2', stream: false, outputPerSecond: 2.6, costUsd: 0.000661 },
      { ts: '2026-12-01T17:20:00.000Z', requestId: 'req-pending', upstreamRequestId: 'b-2', model: 'claude-haiku-4-5', upstream: 'bedrock', path: '/v1/messages', status: 200, ms: 900,
        tokens: null, tokensState: 'pending', profile: null, inferenceRegion: null, stream: null, outputPerSecond: null, costUsd: null },
      { ts: '2026-12-01T17:21:00.000Z', requestId: 'req-429', upstreamRequestId: null, model: null, upstream: null, path: '/v1/messages', status: 429, ms: 2,
        tokens: null, tokensState: 'none', profile: null, inferenceRegion: null, stream: null, outputPerSecond: null, costUsd: null },
    ],
  };
  beforeEach(() => {
    role.admin = true;
    m.useApi.mockImplementation(useApiByPath({ '/config': q(config) }));
    m.useUsageUser.mockReturnValue(q(usage));
    m.useUsageClients.mockReturnValue(q(clients));
    m.useQuotas.mockReturnValue(q(quotas));
    m.useUsers.mockReturnValue(q(users));
    m.useUserDetail.mockReturnValue(q({ ...d, activityHidden: false }));
    m.usePersonRequests.mockReset();
    m.usePersonRequests.mockReturnValue(q(page));
  });
  test('each request with its tokens, estimated cost and a link to its log line; why a row has none', () => {
    render();
    const t = screen.getByRole('table', { name: 'Requests, newest first' });
    const [, first, pending, refused] = within(t).getAllByRole('row');
    expect(first).toHaveTextContent('6,271'); expect(first).toHaveTextContent('$0.0007'); expect(first).toHaveTextContent('1.51 s');
    expect(within(first).getByRole('link')).toHaveAttribute('href', expect.stringContaining('/activity/logs?request_id=a559e346-1e86-4e7d-a186-3948efc2034b'));
    expect(pending).toHaveTextContent('arriving');
    expect(refused).toHaveTextContent('no record'); expect(refused).toHaveTextContent('429');
    expect(first).toHaveTextContent('6,271 / 0'); expect(first).toHaveTextContent('14 / 4');
  });
  test('Older asks for the page before the last one shown; Newer goes back', async () => {
    render();
    expect(m.usePersonRequests).toHaveBeenLastCalledWith(sub, null);
    await userEvent.click(screen.getByRole('button', { name: 'Older' }));
    expect(m.usePersonRequests).toHaveBeenLastCalledWith(sub, '1796144400000');
    expect(screen.getByText(/Page 2/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Newer' }));
    expect(m.usePersonRequests).toHaveBeenLastCalledWith(sub, null);
  });
  test('a cost under $0.0001 reads "<$0.0001", not "$0.0000"', () => {
    m.usePersonRequests.mockReturnValue(q({ ...page, requests: [{ ...page.requests[0], costUsd: 0.000037 }] }));
    render();
    const [, row] = within(screen.getByRole('table', { name: 'Requests, newest first' })).getAllByRole('row');
    expect(row).toHaveTextContent('<$0.0001'); expect(row).not.toHaveTextContent('$0.0000');
  });
  test('says why tokens are missing when invocation logs are off', () => {
    m.usePersonRequests.mockReturnValue(q({ ...page, tokens: { on: false, note: 'Tokens for each request need Bedrock model invocation logs: deploy the Admin Center with CONSOLE_INVOCATION_LOGS=true.' } }));
    render();
    expect(screen.getByText(/CONSOLE_INVOCATION_LOGS=true/)).toBeInTheDocument();
  });
  test('Performance: latency and error rate by model', () => {
    m.useUserDetail.mockReturnValue(q({ ...d, activityHidden: false, byModel: [{ model: 'claude-haiku-4-5', requests: 40, errors: 2, p50: 900, p95: 4200 }] }));
    render();
    const perf = screen.getByText('Latency by model').closest('section') ?? document.body;
    expect(perf).toHaveTextContent('5.0%'); expect(perf).toHaveTextContent('4.20 s');
  });
});

// Sessions & tools, and each request's client, from Claude Code's own events.
describe('Person · sessions, tools and clients', () => {
  const missingAll = { sessions: { ready: false, missing: ['events'] }, tools: { ready: false, missing: ['events'] }, firstToken: { ready: false, missing: ['events'] }, clients: { ready: false, missing: ['events', 'clientNames'] }, repositories: { ready: false, missing: ['events', 'repositories'] }, desktopApp: { ready: false, missing: ['events', 'desktopEvents'] } };
  const settings = (state: string) => Object.fromEntries(['events', 'clientNames', 'repositories', 'desktopEvents', 'content'].map((k) => [k, { state, since: null }]));
  const baseStatus = { editable: true, storage: { ready: true, logGroup: '/claude-gateway/client-events' }, saved: {}, running: null, runningVersion: null, arriving: null };
  beforeEach(() => {
    role.admin = true;
    m.useApi.mockImplementation(useApiByPath({ '/config': q(config) }));
    m.useUsageUser.mockReturnValue(q(usage)); m.useUsageClients.mockReturnValue(q(clients)); m.useQuotas.mockReturnValue(q(quotas)); m.useUsers.mockReturnValue(q(users));
    m.useUserDetail.mockReturnValue(q({ ...d, activityHidden: false }));
  });
  test('events off: each place says which switch it needs, with a link to it', () => {
    ins.status = { ...baseStatus, settings: settings('off'), insights: missingAll };
    m.usePersonRequests.mockReturnValue(q(noRequests));
    render();
    expect(screen.getByText('Sessions: needs Request events')).toBeInTheDocument();
    expect(screen.getByText('Time to first token: needs Request events')).toBeInTheDocument();
    const links = screen.getAllByRole('link', { name: /Turn on/ });
    expect(links[0].getAttribute('href')).toMatch(/^\/platform\/insights(\?[^#]*)?#events$/);
  });
  test('events on: sessions, tools, speed by client, and the client and first token on each request', () => {
    ins.status = { ...baseStatus, settings: settings('on'), insights: Object.fromEntries(Object.keys(missingAll).map((k) => [k, { ready: true, missing: [] }])) };
    ins.sessions = { available: true, next: null, sessions: [{ sessionId: 's-1', start: '2026-12-01T17:00:00.000Z', end: '2026-12-01T17:42:00.000Z', entrypoint: 'claude-vscode', version: '2.1.321', prompts: 4, requests: 11, errors: 1, tools: 9, toolFailures: 2, inputTokens: 1200, outputTokens: 800, cacheReadTokens: 30000, cacheCreationTokens: 0, costUsd: 0.31, models: ['claude-haiku-4-5'], ttftP50: 400 }] };
    ins.activity = { available: true, requests: 11, withClient: 11, errors: [{ error: 'Overloaded', status: '529', count: 1, people: 1 }], tools: [{ tool: 'Edit', uses: 9, failures: 2, p50Ms: 12, p95Ms: 80, rejected: 1 }], clients: [{ entrypoint: 'claude-vscode', version: '2.1.321', requests: 11, people: 1, ttftP50: 400, ttftP95: 1200, durationP50: 2000 }] };
    m.usePersonRequests.mockReturnValue(q({ next: null, tokens: { on: true }, clientEvents: 'on', requests: [{ ts: '2026-12-01T17:10:00.000Z', requestId: 'r-1', upstreamRequestId: 'b-1', model: 'claude-haiku-4-5', upstream: 'bedrock', path: '/v1/messages', status: 200, ms: 2100,
      tokens: { input: 10, output: 50, cacheRead: 0, cacheWrite: 0 }, tokensState: 'ok', profile: null, inferenceRegion: null, stream: true, outputPerSecond: 24, costUsd: 0.0003,
      client: { entrypoint: 'claude-vscode', version: '2.1.321', sessionId: 's-1', source: 'repl_main_thread', ttftMs: 380, promptId: 'p-1' } }] }));
    render();
    const sessions = screen.getByRole('table', { name: 'Sessions, newest first' });
    expect(within(sessions).getAllByRole('row')[1]).toHaveTextContent('42 min');
    expect(within(sessions).getAllByRole('row')[1]).toHaveTextContent('2 failed');
    expect(within(sessions).getAllByRole('row')[1]).toHaveTextContent('$0.31');
    expect(screen.getAllByText('VS Code').length).toBeGreaterThan(0);
    expect(screen.getByText('Edit')).toBeInTheDocument();
    const reqRow = within(screen.getByRole('table', { name: 'Requests, newest first' })).getAllByRole('row')[1];
    expect(reqRow).toHaveTextContent('VS Code 2.1.321');
    expect(reqRow).toHaveTextContent('380 ms first');
    expect(screen.queryByText(/needs Request events/)).toBeNull();
  });
});
