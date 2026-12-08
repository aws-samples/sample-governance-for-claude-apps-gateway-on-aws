// Pricing compared with AWS on view, the Add model sheet (discover → ready & priced → offer), and the
// catalog editor (price rows follow their model, built-ins switch, offer after publish).
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { ApiError } from '@/lib/api';
import { matchKey, type RawModel, type RawPolicy, type RawPriceRow } from '@shared/policyEdit';
import type { DiscoverResp, PriceResp, ReadinessResp } from '@/lib/catalog';
import type { DraftView, PublishResult } from '@/lib/drafts';
import type { ConfigResp } from '@/lib/api';
import { PricingTable } from '@/components/models/Pricing';
import { AddModelSheet } from '@/components/models/AddModelSheet';
import { CatalogEditor } from '@/components/models/CatalogEditor';
import { q, renderWithProviders } from '../utils';

const c = vi.hoisted(() => ({ useDiscover: vi.fn(), usePrice: vi.fn(), usePrices: vi.fn(), useReadiness: vi.fn(), runProbe: vi.fn() }));
vi.mock('@/lib/catalog', async (orig) => ({ ...(await orig<typeof import('@/lib/catalog')>()), ...c }));
const d = vi.hoisted(() => ({ saveDraft: vi.fn(), createDraft: vi.fn(), discardDraft: vi.fn(), takeOver: vi.fn() }));
const n = vi.hoisted(() => ({ api: vi.fn(), authedFetch: vi.fn() }));
vi.mock('@/lib/drafts', async (orig) => ({ ...(await orig<typeof import('@/lib/drafts')>()), ...d }));
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<typeof import('@/lib/api')>()), useApi: () => ({ data: { profiles: [] }, isLoading: false, error: null }), ...n }));
// Review is covered elsewhere; here it publishes straight away so the after-publish step can be tested.
const published: PublishResult = { published: true, at: '2026-10-06T22:00:00Z', title: 'Model catalog changes', kind: 'catalog', beforeSha: 'a', afterSha: 'b', changes: 2, backup: '/tmp/b', files: { config: '/x/gateway.yaml', template: { file: '/x/gateway.yaml.template', written: true } }, deploy: { note: 'Published locally only.', commands: ['./scripts/deploy.sh'], undo: 'cp a b' } };
vi.mock('@/components/policy/edit/Review', () => ({
  Review: ({ onPublished }: { onPublished: (r: PublishResult) => void }) => <button type="button" onClick={() => onPublished(published)}>Publish (stub)</button>,
  PublishedResult: () => <div>Published result</div>,
}));

const SRC = { service: 'Claude Sonnet 5.5 (Amazon Bedrock Edition)', region: 'us-east-1', tier: 'Standard' as const, publishedAt: '2026-09-30T00:19:12Z', readAt: '2026-10-06T22:10:00Z' };
// Real rates read from the AWS Price List on 2026-10-06 (us-east-1, Standard).
const AWS: Record<string, PriceResp> = {
  'us.anthropic.claude-opus-5-5|bedrock': { profile: 'us.anthropic.claude-opus-5-5', upstream: 'bedrock', status: 'found', rates: { input: 4.4, output: 22, cache_read: 0.22, cache_write: 8.8 }, source: { ...SRC, service: 'Claude Opus 5.5 (Amazon Bedrock Edition)', scope: 'geo' } },
  'us.anthropic.claude-sonnet-5-5|bedrock': { profile: 'us.anthropic.claude-sonnet-5-5', upstream: 'bedrock', status: 'found', rates: { input: 2.2, output: 11, cache_read: 0.22, cache_write: 4.4 }, source: { ...SRC, scope: 'geo' } },
  'global.anthropic.claude-sonnet-5-5|bedrock': { profile: 'global.anthropic.claude-sonnet-5-5', upstream: 'bedrock', status: 'found', rates: { input: 2, output: 10, cache_read: 0.2, cache_write: 4 }, source: { ...SRC, scope: 'global' } },
  'us.anthropic.claude-opus-5|bedrock': { profile: 'us.anthropic.claude-opus-5', upstream: 'bedrock', status: 'not_listed', rates: {}, missing: ['input', 'output', 'cache_read', 'cache_write'], source: { ...SRC, service: 'Claude Opus 5 (Amazon Bedrock Edition)', scope: 'geo' } },
};
const OPUS: RawModel = { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', upstream_model: { bedrock: 'us.anthropic.claude-opus-5-5' } };
const OPUS_ROW: RawPriceRow = { upstream: 'bedrock', model: 'claude-opus-5-5', input: 4.4, output: 22, cache_read: 0.22, cache_write: 8.8 };
const BASE: RawPolicy = { match: {}, cli: { availableModels: ['claude-opus-5-5'] } };
const TESTERS: RawPolicy = { name: 'Testers', match: { groups: ['gw-test'] } };
const ready: ReadinessResp = { profile: 'us.anthropic.claude-sonnet-5-5', upstream: 'bedrock', region: 'us-east-1', checks: [
  { id: 'profile', state: 'ok', blocking: false, text: 'Profile active in us-east-1.' },
  { id: 'iam', state: 'ok', blocking: false, text: 'The gateway task role may invoke it (IAM policy simulation).' },
  { id: 'retention', state: 'ok', blocking: false, text: 'No special data retention mode needed.' },
] };
const discover: DiscoverResp = { available: true, region: 'us-east-1', models: [
  { base: 'anthropic.claude-sonnet-5-5', name: 'Claude Sonnet 5.5', variants: [{ profileId: 'us.anthropic.claude-sonnet-5-5', scope: 'geo', status: 'ACTIVE', regions: ['us-east-1', 'us-east-2', 'us-west-2'] }, { profileId: 'global.anthropic.claude-sonnet-5-5', scope: 'global', status: 'ACTIVE', regions: ['us-east-1'] }] },
  { base: 'anthropic.claude-opus-5-5', name: 'Claude Opus 5.5', variants: [{ profileId: 'us.anthropic.claude-opus-5-5', scope: 'geo', status: 'ACTIVE', regions: ['us-east-1'] }] },
] };
beforeEach(() => {
  c.usePrices.mockImplementation((pairs: Array<{ profile: string; upstream: string }>) => new Map(pairs.map((p) => [`${p.profile}|${p.upstream}`, { data: AWS[`${p.profile}|${p.upstream}`], loading: false }])));
  c.usePrice.mockImplementation((p: string | null, u: string | null) => q(p && u ? AWS[`${p}|${u}`] : undefined));
  c.useReadiness.mockReturnValue(q(ready));
  c.useDiscover.mockReturnValue(q(discover));
  c.runProbe.mockResolvedValue({ profileId: 'us.anthropic.claude-sonnet-5-5', ok: true, ms: 420, at: '2026-10-06T22:00:00Z' });
  for (const f of [...Object.values(d), ...Object.values(n)]) f.mockReset();
  localStorage.clear();
});

describe('PricingTable', () => {
  const sonnet: RawModel = { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', upstream_model: { bedrock: 'us.anthropic.claude-sonnet-5-5' } };
  const opus5: RawModel = { id: 'claude-opus-5', upstream_model: { bedrock: 'us.anthropic.claude-opus-5' } };
  test('read-only: matches, custom with today\'s AWS rate, no row, not listed', () => {
    renderWithProviders(<PricingTable models={[OPUS, sonnet, opus5]} rows={[OPUS_ROW, { upstream: 'bedrock', model: 'claude-sonnet-5-5', input: 2.2, output: 11, cache_read: 0.22, cache_write: 4 }]} />);
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('4.4022.000.228.80Matches AWS');
    expect(rows[1]).toHaveTextContent('Custom');
    expect(rows[1]).toHaveTextContent('AWS now cache write (1 h) 4.40');
    expect(rows[2]).toHaveTextContent('Not in the AWS price list (Claude Opus 5 (Amazon Bedrock Edition))');
    expect(screen.queryByRole('textbox')).toBeNull();
  });
  test('editable: Reset to AWS price, Use AWS price for a model with no row', () => {
    const onChange = vi.fn();
    renderWithProviders(<PricingTable editable models={[OPUS, sonnet]} rows={[{ ...OPUS_ROW, cache_write: 9 }]} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /Reset to AWS price/ }));
    expect(onChange).toHaveBeenLastCalledWith([OPUS_ROW]);
    fireEvent.click(screen.getByRole('button', { name: /Use AWS price/ }));
    expect(onChange).toHaveBeenLastCalledWith([{ ...OPUS_ROW, cache_write: 9 }, { upstream: 'bedrock', model: 'claude-sonnet-5-5', input: 2.2, output: 11, cache_read: 0.22, cache_write: 4.4 }]);
    fireEvent.change(screen.getByLabelText('claude-opus-5-5 Input'), { target: { value: '4.5' } });
    expect(onChange).toHaveBeenLastCalledWith([{ ...OPUS_ROW, cache_write: 9, input: 4.5 }]);
  });
  test('a changed profile offers its AWS rates: Update or Keep rates', () => {
    const onChange = vi.fn(); const keep = vi.fn();
    const global: RawModel = { ...sonnet, upstream_model: { bedrock: 'global.anthropic.claude-sonnet-5-5' } };
    const row: RawPriceRow = { upstream: 'bedrock', model: 'claude-sonnet-5-5', input: 2.2, output: 11, cache_read: 0.22, cache_write: 4.4 };
    renderWithProviders(<PricingTable editable models={[global]} rows={[row]} onChange={onChange} changedProfiles={new Set(['bedrock|claude-sonnet-5-5'])} onKeepRates={keep} />);
    expect(screen.getByRole('status')).toHaveTextContent('Use the global AWS rates?');
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    expect(onChange).toHaveBeenCalledWith([{ ...row, input: 2, output: 10, cache_read: 0.2, cache_write: 4 }]);
    expect(keep).toHaveBeenCalledWith('bedrock|claude-sonnet-5-5');
  });
});

describe('AddModelSheet', () => {
  const setup = () => { const onAdd = vi.fn(); renderWithProviders(<AddModelSheet models={[OPUS]} upstreams={['bedrock']} policies={[TESTERS, BASE]} onAdd={onAdd} onClose={() => undefined} />); return onAdd; };
  test('discover → geo profile → readiness and AWS price → edit a rate → offer to the base → add', async () => {
    const onAdd = setup();
    const list = screen.getByRole('listbox', { name: 'Models' });
    expect(within(list).queryByText('Claude Opus 5.5')).toBeNull(); // already in the catalog
    fireEvent.click(within(list).getByText('Claude Sonnet 5.5'));
    const types = screen.getByRole('radiogroup', { name: 'Profile type' });
    expect(within(types).getAllByRole('radio')[0]).toHaveTextContent('AWS $2.20 in · $11.00 out per M tokens');
    expect(within(types).getAllByRole('radio')[1]).toHaveTextContent('AWS $2.00 in · $10.00 out per M tokens');
    expect(screen.getByLabelText('Gateway id')).toHaveValue('claude-sonnet-5-5');
    expect(screen.getByLabelText('Label')).toHaveValue('Claude Sonnet 5.5');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('The gateway task role may invoke it (IAM policy simulation).')).toBeInTheDocument();
    expect(screen.getByLabelText('Gateway uses Input')).toHaveValue('2.20');
    fireEvent.change(screen.getByLabelText('Gateway uses Cache write (1 h)'), { target: { value: '4' } });
    expect(screen.getByRole('table', { name: 'Price' })).toHaveTextContent('Custom');
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(screen.getByText(/Test call answered in 420 ms/)).toBeInTheDocument());
    // Run is an explicit action: always a fresh call, never a cached result shown as new.
    expect(c.runProbe).toHaveBeenLastCalledWith('us.anthropic.claude-sonnet-5-5', true);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText(/Testers · inherits the base list/)).toBeInTheDocument();
    // 3a: each policy says what it is (base / group …) even with few policies.
    expect(screen.getByRole('checkbox', { name: /^Everyone \(base\)\s?· base$/ })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Add to catalog draft' }));
    expect(onAdd).toHaveBeenCalledWith({
      model: { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', upstream_model: { bedrock: 'us.anthropic.claude-sonnet-5-5' } },
      row: { upstream: 'bedrock', model: 'claude-sonnet-5-5', input: 2.2, output: 11, cache_read: 0.22, cache_write: 4 },
      offer: [matchKey(BASE)],
    });
  });
  test('a blocking readiness failure or a missing rate stops at step 2', () => {
    c.useReadiness.mockReturnValue(q({ ...ready, checks: [{ id: 'profile', state: 'fail', blocking: true, text: 'The profile is inactive in us-east-1.' }] }));
    setup();
    fireEvent.click(screen.getByText('Claude Sonnet 5.5'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    c.useReadiness.mockReturnValue(q(ready));
  });
  test('Bedrock unreachable: enter a profile id; a model not in the price list needs all four rates', () => {
    c.useDiscover.mockReturnValue(q({ available: false, region: 'us-east-1', reason: 'TimeoutError: connect timeout', models: [] }));
    setup();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't list Bedrock profiles.TimeoutError: connect timeout");
    fireEvent.click(screen.getByRole('button', { name: 'Enter a profile id instead' }));
    fireEvent.change(screen.getByLabelText('Inference profile id'), { target: { value: 'us.anthropic.claude-opus-5' } });
    expect(screen.getByLabelText('Gateway id')).toHaveValue('claude-opus-5');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText(/isn't in the AWS price list for us-east-1 yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    for (const k of ['Input', 'Output', 'Cache read', 'Cache write (1 h)']) fireEvent.change(screen.getByLabelText(`Gateway uses ${k}`), { target: { value: '1' } });
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
  });
});


describe('AddModelSheet states', () => {
  const setup = (policies: RawPolicy[] = [TESTERS, BASE], onClose = vi.fn()) => { const onAdd = vi.fn(); renderWithProviders(<AddModelSheet models={[OPUS]} upstreams={['bedrock']} policies={policies} onAdd={onAdd} onClose={onClose} />); return { onAdd, onClose }; };
  test('1a listing: placeholder rows while Bedrock answers', () => {
    c.useDiscover.mockReturnValue(q(undefined, { isLoading: true }));
    setup();
    expect(screen.getByText('Listing Bedrock inference profiles…').closest('[aria-busy]')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toHaveAttribute('title', 'Pick a model or enter a profile id');
  });
  test('1c listing failed: the API\'s message word for word, Retry, or enter the id', () => {
    const refetch = vi.fn();
    c.useDiscover.mockReturnValue({ ...q(undefined, { error: new ApiError(502, { error: 'AccessDeniedException', message: 'User is not authorized to perform: bedrock:ListInferenceProfiles' }) }), refetch });
    setup();
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent("Couldn't list Bedrock profiles.");
    expect(alert).toHaveTextContent('User is not authorized to perform: bedrock:ListInferenceProfiles');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalled();
    fireEvent.click(within(alert).getByRole('button', { name: 'Enter a profile id instead' }));
    expect(screen.getByLabelText('Inference profile id')).toBeInTheDocument();
  });
  test('1d nothing new: every Anthropic profile is already in the catalog', () => {
    c.useDiscover.mockReturnValue(q({ ...discover, models: [discover.models[1]] }));
    setup();
    expect(screen.getByText(/Every Anthropic inference profile in this account is already in the catalog/)).toBeInTheDocument();
  });
  test('1e typed id invalid: errors under the fields, Next names what\'s wrong', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Enter a profile id' }));
    fireEvent.change(screen.getByLabelText('Inference profile id'), { target: { value: 'us.anthropic.claude-opus-5-5' } });
    expect(screen.getByText('The catalog already maps this profile (Claude Opus 5.5).')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next' })).toHaveAttribute('title', 'The catalog already maps this profile (Claude Opus 5.5).');
    fireEvent.change(screen.getByLabelText('Inference profile id'), { target: { value: 'us.anthropic.claude-opus-9' } });
    fireEvent.change(screen.getByLabelText('Gateway id'), { target: { value: 'Claude_Opus' } });
    expect(screen.getByText('Lowercase letters, digits, ".", "_" and "-", up to 64.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toHaveAttribute('title', expect.stringMatching(/^Gateway id: Lowercase/));
  });
  test('2c blocking check: Next stays off with the reason; Check again re-runs', () => {
    const refetch = vi.fn();
    c.useReadiness.mockReturnValue({ ...q({ ...ready, checks: [ready.checks[0], { id: 'iam', state: 'fail', blocking: true, text: "The gateway's task role can't call this model", fix: 'allow bedrock:InvokeModel on this profile in the gateway task role' }, ready.checks[2]] }), refetch });
    setup();
    fireEvent.click(screen.getByText('Claude Sonnet 5.5'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByLabelText('blocking')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next' })).toHaveAttribute('title', "Blocked: The gateway's task role can't call this model");
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(refetch).toHaveBeenCalled();
  });
  test('2a checking: the three checks are placeholders, never ticks', () => {
    c.useReadiness.mockReturnValue(q(undefined, { isLoading: true }));
    setup();
    fireEvent.click(screen.getByText('Claude Sonnet 5.5'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getAllByLabelText('checking')).toHaveLength(3);
    expect(screen.queryByLabelText('ok')).toBeNull();
  });
  test('2f test call failed: Bedrock\'s message and Retry (a fresh call); it doesn\'t block', async () => {
    c.runProbe.mockRejectedValueOnce(new ApiError(502, { error: 'ValidationException', message: 'ValidationException: The provided model identifier is invalid.' }));
    setup();
    fireEvent.click(screen.getByText('Claude Sonnet 5.5'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('ValidationException: The provided model identifier is invalid.')).toBeInTheDocument();
    expect(screen.getByText(/Test call failed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText(/Test call answered in 420 ms/)).toBeInTheDocument());
    expect(c.runProbe).toHaveBeenLastCalledWith('us.anthropic.claude-sonnet-5-5', true);
  });
  test('3b many policies: search, tick all with their own list, a count', () => {
    const many: RawPolicy[] = [...Array.from({ length: 8 }, (_, i) => ({ name: `Team ${i}`, match: { groups: [`team-${i}`] }, cli: { availableModels: ['claude-opus-5-5'] } })), TESTERS, BASE];
    const { onAdd } = setup(many);
    fireEvent.click(screen.getByText('Claude Sonnet 5.5'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText(/Add to policies · 1 of 10 ticked/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Tick all 9 with their own list' }));
    expect(screen.getByText(/Add to policies · 9 of 10 ticked/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search policies'), { target: { value: 'team-3' } });
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Add to catalog draft' }));
    expect(onAdd.mock.calls[0][0].offer).toHaveLength(9);
  });
  test('closing with a model picked asks first; Keep going keeps the picks', async () => {
    const { onClose } = setup();
    fireEvent.click(screen.getByText('Claude Sonnet 5.5'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    const dlg = await screen.findByRole('alertdialog');
    expect(dlg).toHaveTextContent('You picked Claude Sonnet 5.5. Nothing has been added to the draft.');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Keep going' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Gateway id')).toHaveValue('claude-sonnet-5-5');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
  test('nothing picked: Cancel closes without asking', () => {
    const { onClose } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});

describe('CatalogEditor', () => {
  const config = { upstreams: [{ provider: 'bedrock', name: 'bedrock', region: 'us-east-1' }], autoIncludeBuiltinModels: false, models: [] } as unknown as ConfigResp;
  const HAIKU: RawModel = { id: 'claude-haiku-4-5', upstream_model: { bedrock: 'us.anthropic.claude-haiku-4-5-20251001-v1:0' } };
  const HAIKU_ROW: RawPriceRow = { upstream: 'bedrock', model: 'claude-haiku-4-5', input: 1.1, output: 5.5, cache_read: 0.11, cache_write: 2.2 };
  const view = (version = 1): DraftView => ({
    draft: { id: 'cat1', kind: 'catalog', title: 'Model catalog changes', origin: 'catalog', focus: null, author: 'a', createdAt: '', updatedAt: '', version, baseSha: 's',
      basePolicies: [TESTERS, BASE], baseModels: [OPUS, HAIKU], policies: [], ids: [], models: [OPUS, HAIKU], holder: null,
      basePricing: [OPUS_ROW, HAIKU_ROW], pricing: [OPUS_ROW, HAIKU_ROW], baseAutoInclude: false, autoInclude: false },
    stale: false, held: null, mine: true, lints: [], errors: 0, warnings: 0, changes: [],
  });
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
  beforeEach(() => { d.saveDraft.mockImplementation(async (_id: string, version: number) => ({ ...view(), draft: { ...view().draft, version: version + 1 } })); });
  const edit = (props: Partial<Parameters<typeof CatalogEditor>[0]> = {}) => { const onDone = vi.fn(); renderWithProviders(<CatalogEditor v={view()} config={config} onDone={onDone} {...props} />); return { onDone }; };
  const menu = (name: string) => { fireEvent.click(screen.getByRole('button', { name: `Actions for ${name}` })); return screen.getByRole('menu'); };
  const openRow = (name: string) => fireEvent.click(screen.getByRole('button', { name: `Show ${name}` }));
  const status = () => screen.getAllByRole('status')[0];

  test('rows are collapsed with the price on the row; expanding shows the fields', () => {
    edit();
    const row = screen.getByText('Claude Opus 5.5').closest('li')!;
    expect(row).toHaveTextContent('$4.40 / $22.00');
    expect(row).toHaveTextContent('offered by 1 policy');
    expect(screen.queryByLabelText(/^Label/)).toBeNull();
    openRow('Claude Opus 5.5');
    expect(screen.getByLabelText(/^Label/)).toHaveValue('Claude Opus 5.5');
    // an existing model's id is fixed: shown as text, not a disabled field
    expect(screen.getByText(/Gateway id · policies refer to it/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/Gateway id/)).toBeNull();
    expect(within(row).getByText('matches AWS')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add blank' })).toBeNull();
  });
  test('remove has no dialog: the row reads Removed · Undo; blocked with the reason while a policy offers it; built-ins switch saves', async () => {
    edit();
    const opus = within(menu('Claude Opus 5.5')).getByRole('menuitem');
    expect(opus).toHaveAttribute('aria-disabled', 'true');
    expect(opus).toHaveTextContent('Offered by Everyone (base). Remove it from that policy first.');
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    fireEvent.click(within(menu('claude-haiku-4-5')).getByRole('menuitem'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const removed = screen.getByText('Removed').closest('li')!;
    expect(removed).toHaveTextContent('claude-haiku-4-5');
    fireEvent.click(screen.getByRole('radio', { name: 'Also gateway built-ins' }));
    await waitFor(() => expect(d.saveDraft).toHaveBeenCalled(), { timeout: 3000 });
    expect(d.saveDraft.mock.calls.at(-1)![2]).toEqual({ models: [OPUS], pricing: [OPUS_ROW], autoInclude: true });
    fireEvent.click(within(removed).getByRole('button', { name: /Undo/ }));
    expect(screen.queryByText('Removed')).toBeNull();
    await waitFor(() => expect(d.saveDraft.mock.calls.at(-1)![2]).toEqual({ models: [OPUS, HAIKU], pricing: [OPUS_ROW, HAIKU_ROW], autoInclude: true }), { timeout: 3000 });
  });
  test('search and the Changed / New / With errors filters', async () => {
    edit();
    openRow('Claude Opus 5.5');
    fireEvent.change(screen.getByLabelText('claude-opus-5-5 on bedrock Input'), { target: { value: '0' } });
    const pills = screen.getByRole('radiogroup', { name: 'Filter models' });
    expect(within(pills).getByRole('radio', { name: /Changed/ })).toHaveTextContent('Changed1');
    expect(within(pills).getByRole('radio', { name: /With errors/ })).toHaveTextContent('With errors1');
    fireEvent.click(within(pills).getByRole('radio', { name: /New/ }));
    expect(screen.getByText(/No models are "new"/)).toBeInTheDocument();
    fireEvent.click(within(pills).getByRole('radio', { name: /All/ }));
    fireEvent.change(screen.getByLabelText('Search models'), { target: { value: 'haiku' } });
    expect(screen.queryByText('Claude Opus 5.5')).toBeNull();
    expect(screen.getAllByText('claude-haiku-4-5').length).toBeGreaterThan(0);
  });
  test('errors block publish with the reason and Go to it', async () => {
    edit();
    openRow('Claude Opus 5.5');
    fireEvent.change(screen.getByLabelText('claude-opus-5-5 on bedrock Input'), { target: { value: '0' } });
    await waitFor(() => expect(status()).toHaveTextContent(/Saved · v2 · 1 error: claude-opus-5-5 on bedrock: enter all four rates/), { timeout: 3000 });
    expect(screen.getByRole('button', { name: 'Review & publish' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Review & publish' })).toHaveAttribute('title', 'Fix the errors first');
    fireEvent.click(screen.getByRole('button', { name: 'Hide Claude Opus 5.5' }));
    expect(screen.queryByLabelText('claude-opus-5-5 on bedrock Input')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Go to it' }));
    expect(screen.getByLabelText('claude-opus-5-5 on bedrock Input')).toBeInTheDocument();
  });
  test('save failed: Not saved with the message, edits kept, Retry now', async () => {
    d.saveDraft.mockRejectedValueOnce(new ApiError(502, { error: 'publish_failed', message: 'S3: SlowDown' }));
    edit();
    openRow('Claude Opus 5.5');
    fireEvent.change(screen.getByLabelText(/^Label/), { target: { value: 'Opus fast' } });
    await waitFor(() => expect(status()).toHaveTextContent('Not saved. S3: SlowDown · your edits are kept on this page'), { timeout: 3000 });
    expect(screen.getByLabelText(/^Label/)).toHaveValue('Opus fast');
    expect(screen.getByRole('button', { name: 'Review & publish' })).toBeDisabled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry now' })); });
    await waitFor(() => expect(status()).toHaveTextContent('Saved · v2'));
    expect(d.saveDraft.mock.calls.at(-1)![2].models[0].label).toBe('Opus fast');
  });
  test('not saved: any in-app link asks first in the console dialog; Stay keeps the page, Leave goes (11)', async () => {
    d.saveDraft.mockRejectedValue(new ApiError(502, { error: 'publish_failed', message: 'S3: SlowDown' }));
    renderWithProviders(<><a href="/spend/limits">Spend limits link</a><CatalogEditor v={view()} config={config} onDone={vi.fn()} /></>, { route: '/access/policies/drafts/cat1' });
    openRow('Claude Opus 5.5');
    fireEvent.change(screen.getByLabelText(/^Label/), { target: { value: 'Opus fast' } });
    await waitFor(() => expect(status()).toHaveTextContent('Not saved.'), { timeout: 3000 });
    fireEvent.click(screen.getByText('Spend limits link'));
    const dlg = await screen.findByRole('alertdialog', { name: 'Leave the catalog draft?' });
    expect(dlg).toHaveTextContent("Your last edit isn't saved.");
    fireEvent.click(within(dlg).getByRole('button', { name: 'Stay' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByLabelText(/^Label/)).toHaveValue('Opus fast');
    // Back is guarded too: the guard entry is on top of history while it says Not saved.
    expect((history.state as Record<string, unknown> | null)?.__leaveGuard).toBe(true);
  });
  test('409: changed elsewhere, Show what changed, then Load vN and re-apply my edit', async () => {
    d.saveDraft.mockRejectedValueOnce(new ApiError(409, { error: 'version_conflict', detail: { current: 8, updatedAt: '2026-10-06T14:06:00Z', author: 'b@x' } }));
    const theirs = { ...view(8), draft: { ...view(8).draft, models: [OPUS, { ...HAIKU, label: 'Haiku (theirs)' }] } };
    n.api.mockResolvedValue(theirs);
    edit();
    openRow('Claude Opus 5.5');
    fireEvent.change(screen.getByLabelText(/^Label/), { target: { value: 'Opus mine' } });
    await waitFor(() => expect(status()).toHaveTextContent(/This draft changed in another tab or by another admin \(v8, \d\d:\d\d UTC\)\. Your last edit wasn't saved\./), { timeout: 3000 });
    expect(screen.getByLabelText(/^Label/)).toBeDisabled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show what changed' })); });
    expect(screen.getByText('Changed Haiku (theirs)')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Load v8 and re-apply my edit' })); });
    await waitFor(() => expect(d.saveDraft).toHaveBeenLastCalledWith('cat1', 8, { models: [{ ...OPUS, label: 'Opus mine' }, { ...HAIKU, label: 'Haiku (theirs)' }], pricing: [OPUS_ROW, HAIKU_ROW], autoInclude: false }));
    await waitFor(() => expect(status()).toHaveTextContent('Saved · v9'));
  });
  test('423 held elsewhere: read-only, Take over through the console dialog', async () => {
    d.saveDraft.mockRejectedValueOnce(new ApiError(423, { error: 'held', detail: { holder: { session: 'x', email: 'b@x', at: new Date().toISOString() } } }));
    d.takeOver.mockResolvedValue({ ...view(3), previousHolder: null });
    edit();
    openRow('Claude Opus 5.5');
    fireEvent.change(screen.getByLabelText(/^Label/), { target: { value: 'Opus mine' } });
    await waitFor(() => expect(status()).toHaveTextContent('Read-only. b@x is editing this draft'), { timeout: 3000 });
    expect(screen.queryByRole('button', { name: 'Discard draft' })).toBeNull();
    expect(screen.getByLabelText(/^Label/)).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Take over editing…' }));
    const dlg = await screen.findByRole('alertdialog', { name: 'Take over editing?' });
    await act(async () => { fireEvent.click(within(dlg).getByRole('button', { name: 'Take over' })); });
    expect(d.takeOver).toHaveBeenCalledWith('cat1');
    await waitFor(() => expect(d.saveDraft).toHaveBeenLastCalledWith('cat1', 3, expect.objectContaining({ models: [{ ...OPUS, label: 'Opus mine' }, HAIKU] })));
    expect(screen.getByLabelText(/^Label/)).toBeEnabled();
  });
  test('another tab holds it (presence): read-only from the start', () => {
    edit({ presence: { mine: false, holder: { session: 'x', email: 'b@x', at: new Date().toISOString() }, refresh: vi.fn() } });
    expect(status()).toHaveTextContent('Read-only. b@x is editing this draft');
    openRow('Claude Opus 5.5');
    expect(screen.getByLabelText(/^Label/)).toBeDisabled();
    expect(screen.getByRole('button', { name: /Add model/ })).toBeDisabled();
  });
  test('Review & publish with nothing pending opens review without saving a new version', async () => {
    edit();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review & publish' })); });
    expect(screen.getByRole('button', { name: 'Publish (stub)' })).toBeInTheDocument();
    expect(d.saveDraft).not.toHaveBeenCalled();
  });
  test('discard failure stays in the dialog and nothing navigates; success leaves', async () => {
    n.authedFetch.mockResolvedValueOnce(json({ error: 'held', detail: { holder: { email: 'b@x' } } }, 423));
    const { onDone } = edit();
    fireEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    const dlg = await screen.findByRole('alertdialog', { name: 'Discard this catalog draft?' });
    await act(async () => { fireEvent.click(within(dlg).getByRole('button', { name: 'Discard draft' })); });
    expect(within(dlg).getByRole('alert')).toHaveTextContent('Someone else is editing this draft.');
    expect(onDone).not.toHaveBeenCalled();
    n.authedFetch.mockResolvedValueOnce(json({ deleted: 'cat1' }));
    await act(async () => { fireEvent.click(within(dlg).getByRole('button', { name: 'Retry' })); });
    await waitFor(() => expect(onDone).toHaveBeenCalled());
  });
  test('leaving while an edit is saving asks first', async () => {
    edit();
    openRow('Claude Opus 5.5');
    fireEvent.change(screen.getByLabelText(/^Label/), { target: { value: 'Opus fast' } });
    expect(status()).toHaveTextContent('Saving…');
    fireEvent.click(screen.getByRole('button', { name: /Models/ }));
    const dlg = await screen.findByRole('alertdialog', { name: 'Leave the catalog draft?' });
    expect(dlg).toHaveTextContent('Your last edit is still saving.');
    fireEvent.click(within(dlg).getByRole('button', { name: 'Stay' }));
  });
  test('add a model: the row opens marked New with Undo; publish, then offer it (retry reuses the policy draft)', async () => {
    const pol = { ...view(), draft: { ...view().draft, id: 'pol1', kind: 'policies' as const, version: 1, policies: [TESTERS, BASE], ids: [matchKey(TESTERS), matchKey(BASE)] } };
    d.createDraft.mockResolvedValue(pol);
    edit();
    fireEvent.click(screen.getByRole('button', { name: /Add model/ }));
    fireEvent.click(screen.getByText('Claude Sonnet 5.5'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add to catalog draft' }));
    const row = screen.getByText('Claude Sonnet 5.5', { selector: 'span.truncate' }).closest('li')!;
    expect(within(row).getByText('New')).toBeInTheDocument();
    expect(within(row).getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(within(row).getByLabelText(/^Label/)).toHaveValue('Claude Sonnet 5.5'); // opened
    expect(row).toHaveTextContent(/to offer in Everyone \(base\) after publish/);
    // Review waits for the save (the button is off while it says Saving…).
    expect(screen.getByRole('button', { name: 'Review & publish' })).toBeDisabled();
    await waitFor(() => expect(status()).toHaveTextContent('Saved · v2'), { timeout: 3000 });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review & publish' })); });
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Publish (stub)' })); });
    expect(d.saveDraft.mock.calls.at(-1)![2]).toMatchObject({ pricing: [OPUS_ROW, HAIKU_ROW, { upstream: 'bedrock', model: 'claude-sonnet-5-5', input: 2.2, output: 11, cache_read: 0.22, cache_write: 4.4 }] });
    expect(screen.getByText(/Live after the next gateway redeploy/)).toBeInTheDocument();
    d.saveDraft.mockRejectedValueOnce(new ApiError(502, { error: 'x', message: 'disk full' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Offer the new model in policies…' })); });
    expect(await screen.findByText(/disk full/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    await waitFor(() => expect(d.saveDraft).toHaveBeenLastCalledWith('pol1', 1, { policies: [TESTERS, { ...BASE, cli: { availableModels: ['claude-opus-5-5', 'claude-sonnet-5-5'] } }], ids: [matchKey(TESTERS), matchKey(BASE)], focus: matchKey(BASE) }));
    expect(d.createDraft).toHaveBeenCalledTimes(1);
    expect(d.createDraft).toHaveBeenCalledWith({ kind: 'policies', title: 'Offer claude-sonnet-5-5' });
  });
});
