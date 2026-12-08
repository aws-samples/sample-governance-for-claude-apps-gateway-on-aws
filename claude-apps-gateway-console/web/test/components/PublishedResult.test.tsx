// The change flow after a save. Managed editing: the saved version's
// Build image and Deploy carry on on the same screen (no hunting for the version on Deployment), with the laptop
// commands tucked away. Local editing: files written, the undo command, and steps 4–5 in your shell.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { ConfigVersion } from '@/lib/api';
import { PublishedResult } from '@/components/policy/edit/Review';
import { SavedFlow } from '@/components/flow/SavedFlow';
import type { LocalPublishResult, ManagedPublishResult } from '@/lib/drafts';
import { q, renderWithProviders } from '../utils';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useConfigHistory: vi.fn() }));
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<typeof import('@/lib/api')>()), ...m }));
const b = vi.hoisted(() => ({ useBuilds: vi.fn(), useVersionBuild: vi.fn(), startBuild: vi.fn() }));
vi.mock('@/lib/builds', async (orig) => ({ ...(await orig<typeof import('@/lib/builds')>()), ...b }));
const dp = vi.hoisted(() => ({ useDeploys: vi.fn(), startDeploy: vi.fn() }));
vi.mock('@/lib/deploys', async (orig) => ({ ...(await orig<typeof import('@/lib/deploys')>()), ...dp }));
const a = vi.hoisted(() => ({ useIsAdmin: vi.fn() }));
vi.mock('@/lib/access', async (orig) => ({ ...(await orig<typeof import('@/lib/access')>()), ...a }));

const base = { published: true as const, at: '2026-10-05T19:46:00Z', draftId: 'd1', title: 'Block .env reads', kind: 'policies' as const, beforeSha: 'a'.repeat(64), afterSha: '4c19e0a2b7d1' + 'b'.repeat(52), changes: 1 };
const managed: ManagedPublishResult = { ...base, mode: 'managed', versionId: 'v42', location: 's3://cfg/gateway.yaml', author: 'a@b.c', publishedBy: 'a@b.c', deploy: { note: 'Saved as a new config version.', commands: ['npm --prefix api run pull-config -- --apply', './scripts/deploy.sh'] } };
const version: ConfigVersion = { versionId: 'v42', uploadedAt: '2026-10-05T19:46:00Z', size: 9000, isLatest: true, sha256: '4c19e0a2b7d1'.padEnd(64, '0'), hash12: '4c19e0a2b7d1', imageTag: null, builtAt: null, taskDefRevisions: [], deployedAt: null, running: false, saved: null, summary: { models: [], availableModels: [], allowCidrs: [], policies: 1, admin: true, upstreams: [] } };

beforeEach(() => {
  a.useIsAdmin.mockReturnValue(true);
  m.useApi.mockReturnValue(q({ gatewayVersion: '2.1.274' }));
  m.useConfigHistory.mockReturnValue(q({ source: 's3://cfg/gateway.yaml', entries: [version] }));
  b.useBuilds.mockReturnValue(q({ available: true, runner: 'codebuild', current: null, recent: [] }));
  b.useVersionBuild.mockReturnValue(q({ available: true, job: null, deploy: null }));
  b.startBuild.mockReset().mockResolvedValue({});
  dp.useDeploys.mockReturnValue(q({ available: true, reason: null, stack: { name: 'ClaudeGatewayStack', status: 'UPDATE_COMPLETE', imageTag: '2.1.274-3c63bbc1a24d', parameterized: true, updatedAt: null }, latest: null, recent: [], manual: [] }));
});

describe('SavedFlow (managed)', () => {
  test('saved: steps 1–3 done, Build image is the next step right here, with a way to Deployment and the laptop commands', () => {
    const done = vi.fn();
    renderWithProviders(<SavedFlow r={managed} onDone={done} />);
    const bar = screen.getByRole('region', { name: 'Change progress' });
    const steps = within(bar).getByRole('list', { name: 'Steps' });
    expect(steps).toHaveTextContent('Step 3: Save version (done)4c19e0a2b7d1');
    expect(steps).toHaveTextContent('Step 4: Build image (next)');
    expect(bar).toHaveTextContent('Step 4 of 5 · Build the image for this version.');
    expect(screen.getByText('Saved as a new config version · "Block .env reads"')).toBeInTheDocument();
    expect(screen.getByText(/Not running yet/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open on Deployment →' })).toHaveAttribute('href', '/platform/deployment?v=v42&tab=build');
    expect(screen.getByText(/pull-config -- --apply/)).toBeInTheDocument();
    fireEvent.click(within(bar).getByRole('button', { name: 'Build image' }));
    expect(b.startBuild).toHaveBeenCalledWith('v42');
    fireEvent.click(within(bar).getByRole('button', { name: 'Done for now' }));
    expect(done).toHaveBeenCalled();
  });
  test('before the version list has the new version: says so, and Done for now still leaves', () => {
    m.useConfigHistory.mockReturnValue(q(undefined));
    renderWithProviders(<SavedFlow r={managed} onDone={() => undefined} />);
    expect(screen.getByRole('region', { name: 'Change progress' })).toHaveTextContent('Saved. Reading the new version…');
    expect(screen.queryByRole('button', { name: 'Build image' })).toBeNull();
  });
  test('a catalog save with new models: offering them comes first, Build without offering skips it', () => {
    const run = vi.fn(), skip = vi.fn();
    renderWithProviders(<SavedFlow r={{ ...managed, kind: 'catalog' }} onDone={() => undefined} offer={{ text: 'claude-sonnet-5-5 → 1 policy.', label: 'Offer the new model in policies…', busy: false, err: null, run, skip }} />);
    const bar = screen.getByRole('region', { name: 'Change progress' });
    expect(within(bar).queryByRole('button', { name: 'Build image' })).toBeNull();
    fireEvent.click(within(bar).getByRole('button', { name: 'Offer the new model in policies…' }));
    expect(run).toHaveBeenCalled();
    fireEvent.click(within(bar).getByRole('button', { name: 'Build without offering' }));
    expect(skip).toHaveBeenCalled();
  });
});

describe('PublishedResult (local)', () => {
  test('files written and the undo command', () => {
    const r: LocalPublishResult = { ...base, backup: '/x/.local/published/1', files: { config: '/x/gateway.yaml', template: { file: '/x/gateway.yaml.template', written: true } }, deploy: { note: 'Published locally only.', commands: ['./scripts/deploy.sh'], undo: 'cp a b' } };
    renderWithProviders(<PublishedResult r={r} onDone={() => undefined} />);
    expect(screen.getByText('Published locally: Block .env reads')).toBeInTheDocument();
    expect(screen.getByText('Undo this publish')).toBeInTheDocument();
  });
  test('in the flow: steps 4–5 happen in your shell, and Done is the one button', () => {
    const r: LocalPublishResult = { ...base, backup: '/x/.local/published/1', files: { config: '/x/gateway.yaml', template: { file: '/x/gateway.yaml.template', written: true } }, deploy: { note: 'Published locally only.', commands: ['./scripts/deploy.sh'], undo: 'cp a b' } };
    const done = vi.fn();
    renderWithProviders(<SavedFlow r={r} onDone={done} />);
    const bar = screen.getByRole('region', { name: 'Change progress' });
    expect(within(bar).getByRole('list', { name: 'Steps' })).toHaveTextContent('Step 4: Build image (not yet)from your shell');
    expect(bar).toHaveTextContent('Live after the next gateway redeploy from your shell');
    fireEvent.click(within(bar).getByRole('button', { name: 'Done' }));
    expect(done).toHaveBeenCalled();
    expect(screen.getByText('Undo this publish')).toBeInTheDocument();
  });
});
