// Platform › Insights: every switch shows where it stands, the admin stages changes and
// sends them through review, a viewer reads only, and a missing log group or missing data says what's next.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { InsightStatus } from '@shared/insights';
import { q, renderWithProviders } from '../utils';

const m = vi.hoisted(() => ({ status: null as unknown, summary: null as unknown, admin: true, created: [] as unknown[], saved: [] as unknown[] }));
vi.mock('@/lib/insights', async (orig) => ({ ...(await orig<typeof import('@/lib/insights')>()),
  useInsightStatus: () => q(m.status), useInsightSummary: () => q(m.summary) }));
vi.mock('@/lib/access', async (orig) => ({ ...(await orig<typeof import('@/lib/access')>()), useIsAdmin: () => m.admin }));
vi.mock('@/lib/drafts', async (orig) => ({ ...(await orig<typeof import('@/lib/drafts')>()),
  useEditMode: () => ({ editable: m.admin, mode: 'managed', loading: false, meta: undefined }),
  createDraft: async (b: unknown) => { m.created.push(b); return { draft: { id: 'd-1', version: 1, kind: 'insights', insights: (b as { insights: unknown }).insights, title: 'Insights settings' }, changes: [], lints: [], errors: 0, warnings: 0, stale: false, held: null, mine: true }; },
  saveDraft: async (_id: string, _v: number, b: unknown) => { m.saved.push(b); return { draft: { id: 'd-1', version: 2 } }; } }));
vi.mock('@/components/policy/edit/Review', () => ({ Review: ({ v }: { v: { draft: { id: string; insights: unknown } } }) => <div>Review of {v.draft.id}: {JSON.stringify(v.draft.insights)}</div> }));
import { Insights } from '@/pages/platform/Insights';

const reading = (o: Partial<InsightStatus['saved']['values']> = {}) => ({ values: { events: false, clientNames: false, repositories: false, desktopEvents: 'error' as const, contentLocked: false, ...o }, blocked: {}, overrides: [], contentOn: [], baseIndex: 1 });
const status = (o: Partial<InsightStatus> = {}): InsightStatus => ({
  editable: true, storage: { ready: true, logGroup: '/claude-gateway/client-events' },
  saved: reading(), running: reading(), runningVersion: { versionId: 'v1', deployedAt: '2026-12-01T14:05:00.000Z', latest: true },
  settings: { events: { state: 'off', since: null }, clientNames: { state: 'off', since: null }, repositories: { state: 'off', since: null }, desktopEvents: { state: 'off', since: null }, content: { state: 'off', since: null } },
  arriving: { total: 0, byEvent: {}, people: 0, last: null, withClient: 0, withRepo: 0, desktop: 0 },
  insights: { sessions: { ready: false, missing: ['events'] }, tools: { ready: false, missing: ['events'] }, firstToken: { ready: false, missing: ['events'] }, clients: { ready: false, missing: ['events', 'clientNames'] }, repositories: { ready: false, missing: ['events', 'repositories'] }, desktopApp: { ready: false, missing: ['events', 'desktopEvents'] } },
  ...o,
});
const row = (label: string) => screen.getByText(label, { selector: 'span.font-semibold' }).closest('li')!;
beforeEach(() => { m.status = status(); m.summary = { available: true, tools: [], clients: [], errors: [], requests: 0, withClient: 0 }; m.admin = true; m.created.length = 0; m.saved.length = 0; });

describe('Platform › Insights', () => {
  it('lists every native switch with its state, what it shows, and what turning it on needs', () => {
    renderWithProviders(<Insights />, { route: '/platform/insights' });
    for (const l of ['Request events', 'Client name and version', 'Repository names', 'Claude Desktop app events', 'Content capture']) expect(row(l)).toBeInTheDocument();
    expect(within(row('Request events')).getByText('Off')).toBeInTheDocument();
    expect(within(row('Request events')).getByText('Sessions')).toBeInTheDocument();
    // Desktop events ride on request events: blocked until those are on
    expect(within(row('Claude Desktop app events')).getByText('Needs Request events on.')).toBeInTheDocument();
    // nothing to show yet below: it says which switch to turn on
    expect(screen.getByText(/Tools used: needs Request events/)).toBeInTheDocument();
  });
  it('stages changes, shows what changed, and sends exactly those to review', async () => {
    renderWithProviders(<Insights />, { route: '/platform/insights' });
    await userEvent.click(within(row('Request events')).getByRole('switch', { name: 'Request events' }));
    await userEvent.click(within(row('Client name and version')).getByRole('switch'));
    expect(within(row('Request events')).getByText('Changed · not saved')).toBeInTheDocument();
    expect(screen.getByText('2 changes')).toBeInTheDocument();
    // with events on, the Desktop level can be picked
    await userEvent.click(within(row('Claude Desktop app events')).getByRole('radio', { name: 'Info' }));
    // switching one back undoes it
    await userEvent.click(within(row('Client name and version')).getByRole('switch'));
    expect(screen.getByText('2 changes')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Review & save/ }));
    expect(m.created).toEqual([{ kind: 'insights', insights: { events: true, desktopEvents: 'info' } }]);
    expect(await screen.findByText(/Review of d-1/)).toBeInTheDocument();
  });
  it('shows saved-not-deployed, waiting and collecting states, with when it was deployed', () => {
    m.status = status({ saved: reading({ events: true, clientNames: true }), running: reading({ events: true }),
      settings: { ...status().settings, events: { state: 'on', since: '2026-12-01T14:05:00.000Z' }, clientNames: { state: 'saved', since: null } },
      arriving: { total: 42, byEvent: { api_request: 20 }, people: 3, last: '2026-12-01T18:00:00.000Z', withClient: 0, withRepo: 0, desktop: 0 } });
    renderWithProviders(<Insights />, { route: '/platform/insights' });
    expect(within(row('Request events')).getByText('Collecting')).toBeInTheDocument();
    expect(within(row('Request events')).getByText(/deployed/)).toBeInTheDocument();
    expect(within(row('Client name and version')).getByText('Saved · not deployed')).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
  });
  it('content capture reads as a lock, never as collecting', () => {
    m.status = status({ saved: reading({ events: true, contentLocked: true }), running: reading({ events: true, contentLocked: true }), settings: { ...status().settings, content: { state: 'on', since: null } } });
    renderWithProviders(<Insights />, { route: '/platform/insights' });
    expect(within(row('Content capture')).getByText('Locked off on devices')).toBeInTheDocument();
    expect(within(row('Content capture')).queryByText('Collecting')).toBeNull();
  });
  it('a viewer reads every state but changes nothing', () => {
    m.admin = false;
    m.status = status({ editable: false, editableReason: 'Only the admin changes these.' });
    renderWithProviders(<Insights />, { route: '/platform/insights' });
    expect(screen.getByText('Only the admin changes these.')).toBeInTheDocument();
    for (const s of screen.getAllByRole('switch')) expect(s).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Lock off now/ })).toBeNull();
  });
  it('before the gateway stack has the pipeline, says so and what to do', () => {
    m.status = status({ editable: false, storage: { ready: false, logGroup: '/claude-gateway/client-events', reason: 'The log group /claude-gateway/client-events doesn\'t exist yet: deploy the gateway stack once.' } });
    renderWithProviders(<Insights />, { route: '/platform/insights' });
    expect(screen.getByText('Client events can\'t be stored yet')).toBeInTheDocument();
    expect(screen.getByText(/doesn't exist yet/)).toBeInTheDocument();
    expect(screen.getByText(/needs the client-events log/)).toBeInTheDocument();
  });
  it('warns when a policy turns content capture on, and names a group policy that overrides a switch', () => {
    m.status = status({ saved: { ...reading(), contentOn: [{ policy: 'Engineering', key: 'env.OTEL_LOG_USER_PROMPTS' }], overrides: [{ setting: 'clientNames', policy: 'Engineering', key: 'env.OTEL_METRICS_INCLUDE_VERSION', value: 'false' }] } });
    renderWithProviders(<Insights />, { route: '/platform/insights' });
    expect(screen.getByText('A policy turns content capture on')).toBeInTheDocument();
    expect(within(row('Client name and version')).getByText(/its people don’t get the Everyone setting/)).toBeInTheDocument();
  });
  it('with data: clients, tools and errors, short lists that expand', async () => {
    m.status = status({ saved: reading({ events: true, clientNames: true }), running: reading({ events: true, clientNames: true }),
      settings: { ...status().settings, events: { state: 'on', since: null }, clientNames: { state: 'on', since: null } },
      insights: { ...status().insights, tools: { ready: true, missing: [] }, sessions: { ready: true, missing: [] }, clients: { ready: true, missing: [] }, firstToken: { ready: true, missing: [] } } });
    m.summary = { available: true, requests: 30, withClient: 30, errors: [{ error: 'Overloaded', status: '529', count: 2, people: 1 }],
      clients: [{ entrypoint: 'cli', version: '2.1.321', requests: 20, people: 3, ttftP50: 420, ttftP95: 1900, durationP50: 2100 }, { entrypoint: 'local-agent', version: '2.1.321', requests: 10, people: 1, ttftP50: 600, ttftP95: null, durationP50: null }],
      tools: Array.from({ length: 12 }, (_, i) => ({ tool: `Tool${i}`, uses: 100 - i, failures: i, p50Ms: 5, p95Ms: 50, rejected: 0 })) };
    renderWithProviders(<Insights />, { route: '/platform/insights' });
    expect(screen.getByText('Terminal')).toBeInTheDocument();
    expect(screen.getByText('Cowork')).toBeInTheDocument();
    expect(screen.getByText('Tool7')).toBeInTheDocument();
    expect(screen.queryByText('Tool9')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Show all 12' }));
    expect(screen.getByText('Tool11')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: 'Filter' }), 'tool1');
    expect(screen.getByText('Tool10')).toBeInTheDocument();
    expect(screen.queryByText('Tool5')).toBeNull();
    expect(screen.getByText('Overloaded')).toBeInTheDocument();
  });
});
