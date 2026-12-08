// Models page: widths, filters and paging at scale, Edit catalog states, the
// model side panel and the test call. Live fixtures from api/test/fixtures/responses; nothing is written.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ModelsResp, Traffic } from '@/lib/models';
import type { DraftsResp } from '@/lib/drafts';
import { ApiError } from '@/lib/api';
import { Models } from '@/pages/spend/Models';
import { TestCall } from '@/components/models/TestCall';
import { q, qError, renderWithProviders, type MockQuery } from '../utils';
import modelsFx from '../../../api/test/fixtures/responses/models.json';
import configFx from '../../../api/test/fixtures/responses/config.json';
import trafficFx from '../../../api/test/fixtures/responses/monitoring_traffic.json';

const a = vi.hoisted(() => ({ useApi: vi.fn(), useModelRouting: vi.fn() }));
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<typeof import('@/lib/api')>()), ...a }));
const dr = vi.hoisted(() => ({ useDrafts: vi.fn(), createDraft: vi.fn() }));
vi.mock('@/lib/drafts', async (orig) => ({ ...(await orig<typeof import('@/lib/drafts')>()), ...dr }));
const ac = vi.hoisted(() => ({ useIsAdmin: vi.fn() }));
vi.mock('@/lib/access', async (orig) => ({ ...(await orig<typeof import('@/lib/access')>()), ...ac }));
const c = vi.hoisted(() => ({ usePrices: vi.fn(), runModelProbe: vi.fn() }));
vi.mock('@/lib/catalog', async (orig) => ({ ...(await orig<typeof import('@/lib/catalog')>()), ...c }));

const models = modelsFx as unknown as ModelsResp;
type Paths = Record<string, MockQuery<unknown>>;
let paths: Paths;
const serve = (over: Paths = {}) => { paths = { '/meta': q({ editMode: 'local' }), '/models': q(models), '/config': q(configFx), '/monitoring/traffic': q(trafficFx as unknown as Traffic), ...over }; };
const width = (w: number) => { Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: w }); };
const noDrafts: DraftsResp = { editMode: 'local', publishedSha: 'x', drafts: [] };
beforeEach(() => {
  width(1280);
  serve();
  a.useApi.mockImplementation((path: string) => paths[path] ?? q(undefined));
  a.useModelRouting.mockReturnValue(q({ upstreams: [{ id: 'bedrock', provider: 'bedrock', region: 'us-east-1' }], rows: [] }));
  dr.useDrafts.mockReturnValue(q(noDrafts));
  ac.useIsAdmin.mockReturnValue(true);
  c.usePrices.mockReturnValue(new Map());
  c.runModelProbe.mockReset();
});
afterEach(() => width(1024));
const render = (route = '/spend/models') => renderWithProviders(<Models />, { route });

/** 30 models over 3 policies: 2 not callable, 5 offered nowhere, traffic on the first 10. */
function atScale(): { m: ModelsResp; t: Traffic } {
  const base = models.models[0];
  const list = Array.from({ length: 30 }, (_, i) => {
    const n = String(i + 1).padStart(2, '0');
    return { ...base, id: `claude-model-${n}`, label: `Model ${n}`, upstreamModel: { bedrock: `us.anthropic.model-${n}` }, exposedByPolicies: i >= 25 ? [] : [0, 1, 2], isDefaultFor: i === 0 ? [0] : [],
      iamDecision: i === 5 || i === 6 ? 'denied' : 'allowed' };
  });
  return { m: { ...models, models: list }, t: { byModel: list.slice(0, 10).map((x, i) => ({ model: x.id, n: 100 - i, errors: 0, p50: 900 })) } };
}

describe('Models page', () => {
  test('1280: five columns, the profile under the model name, no separate profile column', () => {
    render();
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(headers).toEqual(['Model · profile', 'Bedrock', 'Offered in', '$ / Mtok in · out', 'Requests · share']);
    expect(screen.getByText('claude-opus-5-5 · us.anthropic.claude-opus-5-5')).toBeInTheDocument();
  });
  test('readiness a check couldn\'t run is grey with the reason, never "Callable"', () => {
    render();
    const row = screen.getByText('Claude Fable 5').closest('tr')!;
    const cell = within(row).getByText('Retention mode unknown');
    expect(cell).toHaveClass('text-fg-3');
    expect(row).toHaveTextContent(/SDK lacks GetAccountDataRetention/);
    expect(within(row).queryByText('Callable')).toBeNull();
  });
  test('no traffic in range: 0 not blank, and a longer range offered', () => {
    serve({ '/monitoring/traffic': q({ byModel: [] }) });
    render();
    expect(screen.getByText(/No requests in the last 24 h\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show 7 d' })).toBeInTheDocument();
    const row = screen.getAllByText('Claude Opus 5.5').map((e) => e.closest('tr')).find(Boolean)!;
    expect(within(row).getAllByRole('cell').at(-1)).toHaveTextContent('0');
  });
  test('catalog failed: the API\'s message, Retry, and Edit catalog stays off', () => {
    serve({ '/models': qError('upstream timeout'), '/config': { ...qError('config bucket unreachable'), errorUpdatedAt: 1 } });
    render();
    expect(screen.getAllByText("Couldn't read the catalog")[0]).toBeInTheDocument();
    expect(screen.getByText('upstream timeout')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Edit catalog/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Edit catalog/ })).toHaveAttribute('title', 'Waiting for the catalog to load');
  });

  describe('at scale', () => {
    beforeEach(() => { const { m, t } = atScale(); serve({ '/models': q(m), '/monitoring/traffic': q(t) }); });
    test('filter pills with counts, paging at 25, requests sorted high to low', () => {
      render();
      const pills = screen.getByRole('radiogroup', { name: 'Filter models' });
      expect(within(pills).getAllByRole('radio').map((r) => r.textContent)).toEqual(['All30', 'Not callable2', 'Offered nowhere5', 'No requests · 24h20']);
      expect(screen.getByText('1–25 of 30')).toBeInTheDocument();
      const first = screen.getAllByRole('row')[1];
      expect(first).toHaveTextContent('Model 01');
      fireEvent.click(within(pills).getByRole('radio', { name: /Not callable/ }));
      expect(screen.getAllByRole('row')).toHaveLength(3);
      expect(screen.getByText('Model 06')).toBeInTheDocument();
      expect(screen.getAllByText('IAM denies InvokeModel')).toHaveLength(2);
      fireEvent.click(within(pills).getByRole('radio', { name: /Offered nowhere/ }));
      expect(screen.getAllByRole('row')).toHaveLength(6);
    });
    test('search narrows the list and the counts; no match says how to clear it', () => {
      render();
      fireEvent.change(screen.getByLabelText('Search models'), { target: { value: 'model-2' } });
      expect(within(screen.getByRole('radiogroup', { name: 'Filter models' })).getAllByRole('radio')[0]).toHaveTextContent('All10');
      fireEvent.change(screen.getByLabelText('Search models'), { target: { value: 'zzz' } });
      expect(screen.getByText('No models match for "zzz"')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Show all 30' }));
      expect(screen.getByText('1–25 of 30')).toBeInTheDocument();
    });
    test('"Offered in" shows two names and +N; "Who gets which model" lists the top policies and opens all of them', () => {
      const policies = Array.from({ length: 8 }, (_, i) => ({ ...configFx.policies[0], index: i, isCatchAll: i === 7, match: i === 7 ? {} : { groups: [`team-${i}`] }, name: i === 7 ? undefined : `Team ${i}` }));
      serve({ '/models': q(atScale().m), '/monitoring/traffic': q(atScale().t), '/config': q({ ...configFx, policies }) });
      render();
      const row = screen.getByText('Model 02').closest('tr')!;
      expect(row).toHaveTextContent(/Team 0 · Team 1 \+1/);
      fireEvent.click(screen.getByRole('button', { name: 'All 8 policies →' }));
      const sheet = screen.getByRole('dialog', { name: /Who gets which model · 8 policies/ });
      fireEvent.change(within(sheet).getByLabelText('Search policies'), { target: { value: 'team-3' } });
      expect(within(sheet).getByText('Team 3')).toBeInTheDocument();
      expect(within(sheet).queryByText('Team 4')).toBeNull();
    });
  });

  describe('Edit catalog', () => {
    test('disabled while the drafts list loads, so it can\'t start a duplicate', () => {
      dr.useDrafts.mockReturnValue(q(undefined, { isLoading: true }));
      render();
      const b = screen.getByRole('button', { name: /Edit catalog/ });
      expect(b).toBeDisabled();
      expect(b).toHaveAttribute('title', 'Checking for an open catalog draft…');
    });
    test('busy while opening; a second click does nothing', async () => {
      let resolve: (v: unknown) => void = () => undefined;
      dr.createDraft.mockReturnValue(new Promise((r) => { resolve = r; }));
      render();
      fireEvent.click(screen.getByRole('button', { name: /Edit catalog/ }));
      const busy = await screen.findByRole('button', { name: /Opening draft…/ });
      expect(busy).toBeDisabled();
      fireEvent.click(busy);
      expect(dr.createDraft).toHaveBeenCalledTimes(1);
      await act(async () => { resolve({ draft: { id: 'cat1' } }); });
    });
    test('Continue catalog draft for yours; View catalog draft when another admin holds it', () => {
      const summary = { id: 'cat1', kind: 'catalog', title: 'Model catalog changes', origin: 'catalog', focus: null, author: 'a', createdAt: '', updatedAt: new Date().toISOString(), version: 3, stale: false, held: null, errors: 0, warnings: 0, changes: 1 };
      dr.useDrafts.mockReturnValue(q({ ...noDrafts, drafts: [summary] }));
      const { unmount } = render();
      expect(screen.getByRole('button', { name: /Continue catalog draft/ })).toHaveAttribute('title', expect.stringMatching(/^Saved /));
      unmount();
      dr.useDrafts.mockReturnValue(q({ ...noDrafts, drafts: [{ ...summary, held: { session: 'x', email: 'b@x', at: new Date().toISOString() } }] }));
      render();
      expect(screen.getByRole('button', { name: 'View catalog draft' })).toHaveAttribute('title', 'b@x is editing it; opens read-only with Take over');
    });
    test('viewers see it disabled with "Admins only"', () => {
      ac.useIsAdmin.mockReturnValue(false);
      render();
      expect(screen.getByRole('button', { name: /Edit catalog/ })).toBeDisabled();
      expect(screen.getByText('Admins only')).toBeInTheDocument();
    });
  });

  describe('widths', () => {
    test('768: Model | Bedrock | Requests with a chevron; KPI labels shorten', () => {
      width(800);
      render();
      expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Model', 'Bedrock', 'Requests', 'Open']);
      expect(screen.getByText('Default')).toBeInTheDocument();
      expect(screen.queryByText('Default model')).toBeNull();
    });
    test('390: row cards, header actions in ⋯, Routing and Who collapsed with counts', () => {
      width(390);
      render();
      expect(screen.queryByRole('table')).toBeNull();
      const cards = within(screen.getByRole('list', { name: 'Models' })).getAllByRole('listitem');
      expect(cards).toHaveLength(4);
      expect(cards[0]).toHaveTextContent('Claude Opus 5.5');
      fireEvent.click(screen.getByRole('button', { name: 'Page actions' }));
      expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Edit catalog', 'Usage →', 'Policies →']);
      const routing = screen.getByRole('button', { name: /Routing/ });
      expect(routing).toHaveAttribute('aria-expanded', 'false');
      expect(routing).toHaveTextContent('Bedrock · us-east-1');
      expect(screen.getByRole('button', { name: /Who gets which model/ })).toHaveTextContent('1 policy');
      fireEvent.click(routing);
      expect(screen.getByText('Profiles route to')).toBeInTheDocument();
    });
  });

  describe('model side panel', () => {
    test('loading: the panel opens from the URL and holds its place', () => {
      serve({ '/models': q(undefined), '/config': q(undefined) });
      render('/spend/models?model=claude-opus-5-5');
      expect(screen.getByRole('dialog', { name: 'claude-opus-5-5' }).querySelector('[aria-busy]')).toBeInTheDocument();
    });
    test('failed: message and Retry; unknown id says so', () => {
      serve({ '/models': qError('boom'), '/config': { ...qError('down'), errorUpdatedAt: 1 } });
      const { unmount } = render('/spend/models?model=claude-opus-5-5');
      expect(within(screen.getByRole('dialog')).getByText('boom')).toBeInTheDocument();
      unmount();
      serve();
      render('/spend/models?model=nope');
      expect(within(screen.getByRole('dialog')).getByText('Not in the catalog')).toBeInTheDocument();
    });
    test('traffic in range, and no traffic in range with a longer range offered', () => {
      const { unmount } = render('/spend/models?model=claude-opus-5-5');
      expect(within(screen.getByRole('dialog')).getByText(/345 · /)).toBeInTheDocument();
      unmount();
      serve({ '/monitoring/traffic': q({ byModel: [] }) });
      render('/spend/models?model=claude-opus-5-5');
      const dlg = screen.getByRole('dialog');
      expect(within(dlg).getByText(/No requests in the last 24 h\./)).toBeInTheDocument();
      expect(within(dlg).getByRole('button', { name: 'Show 7 d' })).toBeInTheDocument();
    });
  });
});

describe('Test call', () => {
  const ok = (at = new Date().toISOString(), ms = 1214) => ({ id: 'claude-opus-5-5', profileId: 'us.anthropic.claude-opus-5-5', ok: true, ms, at });
  const hm = (iso: string) => `${new Date(iso).toISOString().slice(11, 16)} UTC`;
  test('idle states its cost; live result; Run again is always a fresh call', async () => {
    const at = new Date().toISOString();
    c.runModelProbe.mockResolvedValue(ok(at));
    renderWithProviders(<TestCall id="claude-opus-5-5" />);
    expect(screen.getByText('5 tokens to Bedrock')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send a test call/ })); });
    expect(c.runModelProbe).toHaveBeenLastCalledWith('claude-opus-5-5', false);
    expect(screen.getByText('Reachable')).toBeInTheDocument();
    expect(screen.getByText(`· 1,214 ms · ${hm(at)}`)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Run again' })); });
    expect(c.runModelProbe).toHaveBeenLastCalledWith('claude-opus-5-5', true);
  });
  test('busy: a second click does nothing', async () => {
    let resolve: (v: unknown) => void = () => undefined;
    c.runModelProbe.mockReturnValue(new Promise((r) => { resolve = r; }));
    renderWithProviders(<TestCall id="claude-opus-5-5" />);
    fireEvent.click(screen.getByRole('button', { name: /Send a test call/ }));
    const busy = screen.getByRole('button', { name: /Calling Bedrock…/ });
    expect(busy).toBeDisabled();
    fireEvent.click(busy);
    expect(c.runModelProbe).toHaveBeenCalledTimes(1);
    await act(async () => { resolve(ok()); });
  });
  test('an older (cached) result is labelled with its time, never passed off as new', async () => {
    const old = new Date(Date.now() - 8 * 60_000).toISOString();
    c.runModelProbe.mockResolvedValue(ok(old));
    renderWithProviders(<TestCall id="claude-opus-5-5" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send a test call/ })); });
    expect(screen.getByText(`Result from ${hm(old)}`)).toBeInTheDocument();
    expect(screen.queryByText('Reachable')).toBeNull();
  });
  test('failure: Bedrock\'s message word for word, then Retry (fresh)', async () => {
    c.runModelProbe.mockResolvedValueOnce({ ...ok(), ok: false, error: 'ThrottlingException: Too many tokens, please wait before trying again.' });
    renderWithProviders(<TestCall id="claude-opus-5-5" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Send a test call/ })); });
    expect(screen.getByRole('alert')).toHaveTextContent('Failed · ThrottlingException: Too many tokens, please wait before trying again.');
    c.runModelProbe.mockRejectedValueOnce(new ApiError(403, { error: 'view_only', message: 'Test calls are for admins only: they spend tokens.' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(c.runModelProbe).toHaveBeenLastCalledWith('claude-opus-5-5', true);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Test calls are for admins only: they spend tokens.'));
  });
  test('viewers: disabled, "Admins only · it spends tokens"', () => {
    ac.useIsAdmin.mockReturnValue(false);
    renderWithProviders(<TestCall id="claude-opus-5-5" />);
    expect(screen.getByRole('button', { name: /Send a test call/ })).toBeDisabled();
    expect(screen.getByText('Admins only · it spends tokens')).toBeInTheDocument();
  });
});
