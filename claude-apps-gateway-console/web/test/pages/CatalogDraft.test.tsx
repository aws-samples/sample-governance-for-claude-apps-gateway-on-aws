// The catalog draft inside the real DraftEditor: an autosave
// must not restart the editor. The draft view lives in the query cache exactly as in the app; only the network is faked.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import type { RawModel, RawPolicy, RawPriceRow } from '@shared/policyEdit';
import type { DraftView, PublishResult } from '@/lib/drafts';
import type { ConfigResp } from '@/lib/api';
import { DraftEditor } from '@/pages/access/DraftEditor';
import fixtureConfig from '../../../api/test/fixtures/responses/config.json';
import { makeQueryClient, q, renderWithProviders, type MockQuery } from '../utils';

const net = vi.hoisted(() => ({ authedFetch: vi.fn(), useApi: vi.fn(), useUsers: vi.fn() }));
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<typeof import('@/lib/api')>()), ...net }));
const d = vi.hoisted(() => ({ saveDraft: vi.fn() }));
vi.mock('@/lib/drafts', async (orig) => ({ ...(await orig<typeof import('@/lib/drafts')>()), ...d }));
const c = vi.hoisted(() => ({ useDiscover: vi.fn(), usePrices: vi.fn(), usePrice: vi.fn(), useReadiness: vi.fn() }));
vi.mock('@/lib/catalog', async (orig) => ({ ...(await orig<typeof import('@/lib/catalog')>()), ...c }));
const published: PublishResult = { published: true, at: '2026-10-06T22:00:00Z', title: 'Model catalog changes', kind: 'catalog', beforeSha: 'a', afterSha: 'b', changes: 1, backup: '/tmp/b', files: { config: '/x/gateway.yaml', template: { file: null, written: false } }, deploy: { note: 'Published locally only.', commands: [], undo: 'cp a b' } };
vi.mock('@/components/policy/edit/Review', async (orig) => ({
  ...(await orig<typeof import('@/components/policy/edit/Review')>()),
  Review: ({ onPublished }: { onPublished: (r: PublishResult) => void }) => <button type="button" onClick={() => onPublished(published)}>Publish (stub)</button>,
  PublishedResult: () => <div>Published result</div>,
}));

const OPUS: RawModel = { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', upstream_model: { bedrock: 'us.anthropic.claude-opus-5-5' } };
const OPUS_ROW: RawPriceRow = { upstream: 'bedrock', model: 'claude-opus-5-5', input: 4.4, output: 22, cache_read: 0.22, cache_write: 8.8 };
const BASE: RawPolicy = { match: {}, cli: { availableModels: ['claude-opus-5-5'] } };
const view = (version = 1): DraftView => ({
  draft: { id: 'cat1', kind: 'catalog', title: 'Model catalog changes', origin: 'catalog', focus: null, author: 'a@x', createdAt: '2026-10-06T20:00:00Z', updatedAt: '2026-10-06T20:00:00Z', version, baseSha: 's',
    basePolicies: [BASE], baseModels: [OPUS], policies: [], ids: [], models: [OPUS], holder: null, basePricing: [OPUS_ROW], pricing: [OPUS_ROW], baseAutoInclude: false, autoInclude: false },
  stale: false, held: null, mine: true, lints: [], errors: 0, warnings: 0, changes: [],
});
const config = fixtureConfig as unknown as ConfigResp;
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  net.useApi.mockImplementation((path: string): MockQuery<unknown> => (path === '/meta' ? q({ editMode: 'local' }) : path === '/config' ? q(config) : path === '/models/profiles' ? q({ profiles: [] }) : q(undefined)));
  net.useUsers.mockReturnValue(q(undefined));
  // Presence: this tab holds the draft.
  net.authedFetch.mockImplementation(async (url: string) => (String(url).includes('/heartbeat') ? json({ mine: true, holder: null, version: 1 }) : json({ released: true })));
  c.usePrices.mockReturnValue(new Map());
  c.usePrice.mockReturnValue(q(undefined));
  c.useReadiness.mockReturnValue(q(undefined));
  c.useDiscover.mockReturnValue(q({ available: true, region: 'us-east-1', models: [] }));
  d.saveDraft.mockReset();
  d.saveDraft.mockImplementation(async (_id: string, version: number, body: { models?: RawModel[] }) => ({ ...view(version + 1), draft: { ...view(version + 1).draft, models: body.models ?? [OPUS] } }));
  localStorage.clear();
});
const render = () => {
  const qc = makeQueryClient();
  qc.setQueryData(['draft', 'cat1'], view());
  renderWithProviders(<Routes><Route path="/access/policies/drafts/:id" element={<DraftEditor />} /></Routes>, { route: '/access/policies/drafts/cat1', queryClient: qc });
  return qc;
};
/** Change the first model's label through the editor (rows are collapsed: open it first). */
const editLabel = async (text: string) => {
  const toggle = screen.queryByRole('button', { name: /Show Claude Opus 5\.5/ });
  if (toggle) fireEvent.click(toggle);
  fireEvent.change((await screen.findAllByLabelText(/^Label/))[0], { target: { value: text } });
};

describe('catalog draft: autosave keeps the editor (remount regression)', () => {
  test('Review & publish opens after an autosave', async () => {
    render();
    await editLabel('Opus (fast)');
    await waitFor(() => expect(d.saveDraft).toHaveBeenCalledTimes(1), { timeout: 3000 });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review & publish' })); });
    expect(await screen.findByRole('button', { name: 'Publish (stub)' })).toBeInTheDocument();
    // Nothing was pending, so opening review didn't save an empty version.
    expect(d.saveDraft).toHaveBeenCalledTimes(1);
  });
  test('Add model stays open across a save', async () => {
    render();
    await editLabel('Opus (fast)');
    fireEvent.click(screen.getByRole('button', { name: /Add model/ }));
    expect(screen.getByRole('dialog', { name: 'Add a model' })).toBeInTheDocument();
    await waitFor(() => expect(d.saveDraft).toHaveBeenCalledTimes(1), { timeout: 3000 });
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.getByRole('dialog', { name: 'Add a model' })).toBeInTheDocument();
  });
});
