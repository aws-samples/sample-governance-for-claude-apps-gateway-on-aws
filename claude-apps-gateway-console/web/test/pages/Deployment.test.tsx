// Deployment: four facts (running version, saved config vs running, ECS tasks, database) with side sheets, then the
// configuration history: every saved gateway.yaml on the left, one version on the right opening on Changes against
// the previous version. Compare picks any two versions.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { ConfigDiffResp, ConfigHistoryResp, InfraResp, PostureResp } from '@/lib/api';
import type { ConfigIntegrity, SavedState } from '@shared/types';
import { Deployment } from '@/pages/platform/Deployment';
import { ERROR_BOX, q, qError, renderWithProviders, useApiByPath } from '../utils';
import history from '../../../api/test/fixtures/responses/config_history.json';
import diff from '../../../api/test/fixtures/responses/config_diff.json';
import integrity from '../../../api/test/fixtures/responses/config_integrity.json';
import infra from '../../../api/test/fixtures/responses/monitoring_infra.json';
import posture from '../../../api/test/fixtures/responses/security_posture.json';

const m = vi.hoisted(() => ({ useApi: vi.fn(), useConfigHistory: vi.fn(), useConfigDiff: vi.fn(), useConfigVersion: vi.fn(), useInfra: vi.fn(), usePosture: vi.fn(), useConfigState: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/api')>()), ...m }));
const d = vi.hoisted(() => ({ apiSend: vi.fn() }));
const bl = vi.hoisted(() => ({ useBuilds: vi.fn(), useVersionBuild: vi.fn(), startBuild: vi.fn() }));
vi.mock('@/lib/builds', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/builds')>()), ...bl }));
vi.mock('@/lib/drafts', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/drafts')>()), ...d }));

const entries = history.entries;
const running = entries.find((e) => e.running)!;
const previous = entries[entries.indexOf(running) + 1];

describe('Deployment', () => {
  beforeEach(() => {
    m.useApi.mockImplementation(useApiByPath({ '/config/integrity': q(integrity as unknown as ConfigIntegrity) }));
    m.useConfigHistory.mockReturnValue(q(history as unknown as ConfigHistoryResp));
    m.useConfigDiff.mockImplementation((a: string | null, b: string | null) => (a && b && a !== b ? q({ ...diff, a, b } as unknown as ConfigDiffResp) : q(undefined)));
    m.useConfigVersion.mockReturnValue(q({ yaml: 'listen:\n  port: 8080\n' }));
    m.useInfra.mockReturnValue(q(infra as unknown as InfraResp));
    m.usePosture.mockReturnValue(q(posture as unknown as PostureResp));
    m.useConfigState.mockReturnValue(q(undefined));
    d.apiSend.mockReset();
    bl.useBuilds.mockReturnValue(q({ available: true, runner: 'codebuild', current: null, recent: [] }));
    bl.useVersionBuild.mockReturnValue(q({ available: true, job: null, deploy: null }));
  });

  test('facts: running version from history, saved config matches by image tag, tasks with steady state, database', () => {
    renderWithProviders(<Deployment />, { route: '/platform/deployment' });
    const ver = screen.getByText('Running version').closest('section')!;
    expect(ver).toHaveTextContent(running.imageTag!);
    expect(ver).toHaveTextContent(`rev ${running.taskDefRevisions[running.taskDefRevisions.length - 1].revision}`);
    const saved = screen.getByText('Saved config').closest('section')!;
    expect(saved).toHaveTextContent('Matches running');
    expect(saved).toHaveTextContent(`by image tag · sha ${integrity.savedSha256.slice(0, 12)}`);
    expect(saved).not.toHaveTextContent('tasks verified');
    const tasks = screen.getByText('Tasks').closest('section')!;
    expect(tasks).toHaveTextContent(`${infra.ecs.running} / ${infra.ecs.desired}`);
    expect(tasks).toHaveTextContent(`rollout ${infra.ecs.rollout.toLowerCase()} · steady since ${infra.ecs.events[0].t.slice(11, 16)}`);
    const db = screen.getByText('Database').closest('section')!;
    expect(db).toHaveTextContent(infra.rds!.status);
    expect(db).toHaveTextContent(`backups ${infra.rds!.backupRetentionDays} d`);
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });

  test('sheets: ECS events and database details open from their cards', () => {
    renderWithProviders(<Deployment />, { route: '/platform/deployment' });
    fireEvent.click(screen.getByRole('button', { name: 'Events →' }));
    const events = screen.getByRole('dialog', { name: 'ECS service events' });
    // The "(service name)" prefix is dropped; the timestamp is shown as MM-DD HH:MM UTC.
    expect(events).toHaveTextContent(`${infra.ecs.events[0].t.slice(5, 10)} ${infra.ecs.events[0].t.slice(11, 16)} UTChas reached a steady state.`);
    fireEvent.click(within(events).getByRole('button', { name: /Close/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Details →' }));
    expect(screen.getByRole('dialog', { name: 'Database' })).toHaveTextContent(infra.rds!.engine);
  });

  test('history: one line per version, the running one selected, right pane opens on Changes vs the previous version', () => {
    renderWithProviders(<Deployment />, { route: '/platform/deployment' });
    const list = screen.getByRole('listbox', { name: 'Configuration versions' });
    const options = within(list).getAllByRole('option');
    expect(options).toHaveLength(entries.length);
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[0]).toHaveTextContent('Running');
    expect(options[0]).toHaveTextContent(`${running.summary.models.length} models · ${running.summary.policies} policy · caps on · allow ${running.summary.allowCidrs.join(', ')}`);
    expect(options[0]).not.toHaveTextContent('Latest upload');
    const pane = screen.getByRole('region', { name: `Version ${running.imageTag}` });
    expect(pane).toHaveTextContent(`Compared with the previous version ${previous.imageTag}`);
    expect(pane).toHaveTextContent(`+${diff.added} −${diff.removed} lines`);
    expect(within(pane).getByRole('table', { name: 'Unified diff' })).toBeInTheDocument();
    expect(m.useConfigDiff).toHaveBeenCalledWith(previous.versionId, running.versionId);
  });

  test('history: picking a version and the Details / gateway.yaml tabs; the oldest version has nothing to compare with', () => {
    renderWithProviders(<Deployment />, { route: '/platform/deployment' });
    const list = screen.getByRole('listbox', { name: 'Configuration versions' });
    const oldest = entries[entries.length - 1];
    fireEvent.click(within(within(list).getAllByRole('option')[entries.length - 1]).getByRole('button'));
    const pane = screen.getByRole('region', { name: `Version ${oldest.imageTag}` });
    expect(pane).toHaveTextContent('First saved version');
    const view = within(pane).getByRole('radiogroup', { name: 'Version view' });
    fireEvent.click(within(view).getByRole('radio', { name: 'Details' }));
    expect(pane).toHaveTextContent(oldest.versionId);
    expect(pane).toHaveTextContent(oldest.sha256);
    fireEvent.click(within(view).getByRole('radio', { name: 'gateway.yaml' }));
    expect(pane).toHaveTextContent('port: 8080');
    expect(m.useConfigVersion).toHaveBeenCalledWith(oldest.versionId);
  });

  test('compare: defaults to the deploy before the running version against the running one; swap flips them', () => {
    renderWithProviders(<Deployment />, { route: '/platform/deployment' });
    fireEvent.click(screen.getByRole('button', { name: 'Compare…' }));
    const pane = screen.getByRole('region', { name: 'Compare versions' });
    expect(within(pane).getByRole('combobox', { name: 'Version A' })).toHaveValue(previous.versionId);
    expect(within(pane).getByRole('combobox', { name: 'Version B' })).toHaveValue(running.versionId);
    expect(within(pane).getByRole('table', { name: 'Unified diff' })).toBeInTheDocument();
    fireEvent.click(within(pane).getByRole('button', { name: 'Swap versions' }));
    expect(within(pane).getByRole('combobox', { name: 'Version A' })).toHaveValue(running.versionId);
    expect(within(pane).getByRole('combobox', { name: 'Version B' })).toHaveValue(previous.versionId);
    fireEvent.click(screen.getByRole('button', { name: 'Close compare' }));
    expect(screen.getByRole('region', { name: `Version ${running.imageTag}` })).toBeInTheDocument();
  });

  test('unavailable: history and infra errors degrade to dashes and empties, never the ErrorBox', () => {
    m.useConfigHistory.mockReturnValue(qError<ConfigHistoryResp>());
    m.useInfra.mockReturnValue(qError<InfraResp>());
    m.useApi.mockImplementation(useApiByPath({ '/config/integrity': qError<ConfigIntegrity>() }));
    renderWithProviders(<Deployment />, { route: '/platform/deployment' });
    expect(screen.getByText('Running version').closest('section')).toHaveTextContent('—');
    expect(screen.getByText('Saved config').closest('section')).toHaveTextContent('—');
    expect(screen.getByText('Tasks').closest('section')).toHaveTextContent('—');
    expect(screen.getByText('Config history unavailable')).toBeInTheDocument();
    expect(document.querySelector(ERROR_BOX)).toBeNull();
  });
  const state = (s: Partial<SavedState>): SavedState => ({ status: 'match', ahead: 0, latest: null, running: { tag: running.imageTag, hash12: running.hash12, versionId: running.versionId }, import: { available: false }, ...s });
  test('a version saved after the running one shows as ahead, with who saved it, and tops History as not built', () => {
    const unbuilt = { ...running, versionId: 'vNEW', isLatest: true, running: false, imageTag: null, builtAt: null, deployedAt: null, taskDefRevisions: [], hash12: '4c19e0a2b7d1', uploadedAt: '2026-10-05T19:46:00Z', saved: { publishedBy: 'avery@example.com', author: 'avery@example.com', title: 'Block .env reads', draftId: 'x', kind: 'policies', changes: 1, baseSha: '', baseVersionId: running.versionId, at: '2026-10-05T19:46:00Z' } };
    m.useConfigHistory.mockReturnValue(q({ ...history, entries: [unbuilt, ...entries.map((e) => ({ ...e, isLatest: false }))] } as unknown as ConfigHistoryResp));
    m.useConfigState.mockReturnValue(q(state({ status: 'ahead', ahead: 1, latest: { versionId: 'vNEW', hash12: unbuilt.hash12, uploadedAt: unbuilt.uploadedAt, saved: unbuilt.saved } })));
    renderWithProviders(<Deployment />, { route: '/platform/deployment' });
    const saved = screen.getByText('Saved config').closest('section')!;
    expect(saved).toHaveTextContent('1 version ahead');
    expect(saved).toHaveTextContent('by avery@example.com · not built yet');
    const first = within(screen.getByRole('listbox', { name: 'Configuration versions' })).getAllByRole('option')[0];
    expect(first).toHaveTextContent('4c19e0a2b7d1');
    expect(first).toHaveTextContent('Saved · not built');
    expect(first).toHaveTextContent('saved 10-05 19:46 by avery@example.com · "Block .env reads"');
    expect(screen.queryByRole('button', { name: /Import/ })).toBeNull();
    // The unbuilt version opens on Build & deploy.
    fireEvent.click(within(first).getByRole('button'));
    const pane = screen.getByRole('region', { name: 'Version 4c19e0a2b7d1' });
    expect(within(within(pane).getByRole('radiogroup', { name: 'Version view' })).getByRole('radio', { name: 'Build & deploy' })).toBeChecked();
    expect(within(pane).getByRole('button', { name: 'Build image' })).toBeInTheDocument();
    expect(bl.useVersionBuild).toHaveBeenCalledWith('vNEW');
  });
  test('a running image whose config is no saved version gets the banner and Import, which posts once', async () => {
    m.useConfigState.mockReturnValue(q(state({ status: 'outside', running: { tag: '2.1.274-1a2b3c4d5e6f', hash12: '1a2b3c4d5e6f', versionId: null }, import: { available: true, file: '/x/gateway.yaml' } })));
    d.apiSend.mockResolvedValue({ imported: true, versionId: 'v9' });
    renderWithProviders(<Deployment />, { route: '/platform/deployment' });
    expect(screen.getByRole('status')).toHaveTextContent('The running image 2.1.274-1a2b3c4d5e6f was deployed outside the Admin Center.');
    expect(screen.getByText('Saved config').closest('section')).toHaveTextContent("Running isn't a saved version");
    fireEvent.click(screen.getByRole('button', { name: 'Import its config as a saved version' }));
    expect(d.apiSend).toHaveBeenCalledWith('POST', '/config/import', {});
    expect(d.apiSend).toHaveBeenCalledTimes(1);
  });
  test('without a matching local file, the banner says why and offers no Import', () => {
    m.useConfigState.mockReturnValue(q(state({ status: 'outside', import: { available: false, reason: 'Import runs from the Admin Center on the laptop that built the running image.' } })));
    renderWithProviders(<Deployment />, { route: '/platform/deployment' });
    expect(screen.getByRole('status')).toHaveTextContent('Import runs from the Admin Center on the laptop that built the running image.');
    expect(screen.queryByRole('button', { name: /Import/ })).toBeNull();
  });
});
