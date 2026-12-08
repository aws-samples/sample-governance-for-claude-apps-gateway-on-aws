// Review + gateway check (change flow step 2): the flow bar's one filled button is the next step (Run gateway check,
// then Save / Publish after a pass, the fix after a rejection); publish needs a pass for this exact draft version and
// asks in the console dialog; a rejection names the policy and setting in the editor's words; the can't-run state says
// why.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Review } from '@/components/policy/edit/Review';
import type { CheckResp, DraftView } from '@/lib/drafts';
import { q, renderWithProviders } from '../utils';

const m = vi.hoisted(() => ({ useDraftCheck: vi.fn(), runDraftCheck: vi.fn(), useDraftDiff: vi.fn(), publishDraft: vi.fn(), useInvalidateAfterPublish: vi.fn() }));
vi.mock('@/lib/drafts', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/drafts')>()), ...m }));

const view: DraftView = {
  draft: {
    id: 'd1', kind: 'policies', title: 'Block bypass', origin: 'edit', focus: null, author: 'avery@example.com', createdAt: '2026-10-06T20:00:00Z', updatedAt: '2026-10-06T20:01:00Z',
    version: 3, baseSha: 'abc', basePolicies: [], baseModels: [], models: [], holder: null, ids: ['k0', 'k1'],
    policies: [{ name: 'Testers', match: { groups: ['gw-test'] }, desktop: { banner: { enabled: true, text: 'x' } } }, { match: {}, desktop: { modelDiscoveryEnabled: 'nope' as unknown as boolean } }],
  },
  stale: false, held: null, mine: true, lints: [], errors: 0, warnings: 0,
  changes: [{ policy: 'Everyone (base)', kind: 'set', key: 'desktop.modelDiscoveryEnabled', before: false, after: 'nope' }],
};
const result = (status: 'passed' | 'rejected' | 'error' | 'running', extra: Partial<NonNullable<CheckResp['result']>> = {}): CheckResp => ({
  sha: '4c19e0a2b7d1aaaa', result: { status, sha: '4c19e0a2b7d1aaaa', image: 'acct.dkr.ecr.us-east-1.amazonaws.com/claude-gateway:2.1.274-92cc4c995549', gatewayVersion: '2.1.274', ms: 38_000, at: new Date().toISOString(), message: null, issues: [], log: [], ...extra },
});

beforeEach(() => {
  m.useDraftDiff.mockReturnValue(q(undefined));
  m.useInvalidateAfterPublish.mockReturnValue(async () => undefined);
  m.runDraftCheck.mockReset(); m.publishDraft.mockReset();
});
const card = () => screen.getByRole('heading', { name: 'Gateway check' }).closest('section')!;
const bar = () => screen.getByRole('region', { name: 'Change progress' });
const saveBtn = () => screen.queryByRole('button', { name: /^(Publish locally|Save new version)…$/ });

describe('Review: the gateway check is the next step, in the flow bar', () => {
  test('not checked yet: the bar\'s one filled button is Run gateway check; no save button; a pass makes Save the next step', async () => {
    m.useDraftCheck.mockReturnValue(q({ sha: '4c19e0a2b7d1aaaa', result: null }));
    m.runDraftCheck.mockResolvedValue(result('passed'));
    renderWithProviders(<Review v={view} onPublished={() => undefined} />);
    expect(card()).toHaveTextContent('Step 2 of 5');
    expect(card()).toHaveTextContent('Not run for this version of the draft (v3). Saving needs a pass.');
    expect(bar()).toHaveTextContent('Step 2 of 5 · Run the gateway check.');
    expect(within(bar()).getByRole('list', { name: 'Steps' })).toHaveTextContent('Step 2: Gateway check (next)');
    expect(saveBtn()).toBeNull();
    fireEvent.click(within(bar()).getByRole('button', { name: 'Run gateway check' }));
    expect(m.runDraftCheck).toHaveBeenCalledWith('d1');
    await waitFor(() => expect(card()).toHaveTextContent('Passedgateway 2.1.274 accepted this config'));
    expect(bar()).toHaveTextContent('Step 3 of 5 · Publish it locally.');
    expect(saveBtn()).toBeEnabled();
  });

  test('passed: Publish asks in the console dialog, then publishes this version', async () => {
    m.useDraftCheck.mockReturnValue(q(result('passed')));
    const onPublished = vi.fn();
    m.publishDraft.mockResolvedValue({ published: true });
    renderWithProviders(<Review v={view} onPublished={onPublished} />);
    expect(card()).toHaveTextContent('sha 4c19e0a2b7d1 · 38 s');
    expect(card()).toHaveTextContent('image 2.1.274-92cc4c995549');
    expect(within(bar()).getByRole('list', { name: 'Steps' })).toHaveTextContent('Step 2: Gateway check (done)passed · 38 s');
    fireEvent.click(saveBtn()!);
    const dlg = await screen.findByRole('alertdialog', { name: 'Publish this draft locally?' });
    expect(m.publishDraft).not.toHaveBeenCalled();
    fireEvent.click(within(dlg).getByRole('button', { name: 'Publish locally' }));
    await waitFor(() => expect(m.publishDraft).toHaveBeenCalledWith('d1', 3));
    await waitFor(() => expect(onPublished).toHaveBeenCalledWith({ published: true }));
  });

  test('rejected: the gateway\'s error is named by policy and setting; the next step is the fix, and there\'s no save', () => {
    m.useDraftCheck.mockReturnValue(q(result('rejected', {
      message: 'managed.policies[1].desktop invalid:\n  Managed config "modelDiscoveryEnabled" is not a valid boolean',
      issues: [{ path: 'managed.policies[1].desktop.modelDiscoveryEnabled', policyIndex: 1, block: 'desktop', key: 'modelDiscoveryEnabled', message: 'Managed config "modelDiscoveryEnabled" is not a valid boolean' }],
      log: ['claude gateway: managed.policies[1].desktop invalid:'],
    })));
    const back = vi.fn();
    renderWithProviders(<Review v={view} onPublished={() => undefined} onBack={back} />);
    expect(card()).toHaveTextContent('Gateway rejected this config');
    expect(card()).toHaveTextContent('Everyone (base) · Model discovery · Managed config "modelDiscoveryEnabled" is not a valid boolean');
    expect(card()).toHaveTextContent('managed.policies[1].desktop.modelDiscoveryEnabled');
    expect(bar()).toHaveTextContent('The gateway rejected this config. Fix the setting, then check again.');
    fireEvent.click(within(bar()).getByRole('button', { name: 'Go to the setting →' }));
    expect(back).toHaveBeenCalledTimes(1);
    fireEvent.click(within(card()).getByRole('button', { name: /Go to setting/ }));
    expect(back).toHaveBeenCalledTimes(2);
    expect(within(bar()).getByRole('button', { name: 'Run again' })).toBeEnabled();
    expect(saveBtn()).toBeNull();
  });

  test('2.1.309 pass with warnings: an unknown Desktop key is named by policy and key; a whole-file note has no path; Publish still works', () => {
    m.useDraftCheck.mockReturnValue(q(result('passed', {
      gatewayVersion: '2.1.309',
      warnings: [
        { path: 'managed.policies[1].desktop.notARealSetting', policyIndex: 1, block: 'desktop', key: 'notARealSetting', message: 'unknown to the apps gateway\'s bundled Claude Desktop schema (it may be newer). Sent to Claude Desktop as written.' },
        { path: '', policyIndex: null, block: null, key: null, message: 'Claude Code settings outside a code: block do not reach the Code tab of a Claude Desktop connected through bootstrapUrl.' },
      ],
    })));
    renderWithProviders(<Review v={view} onPublished={() => undefined} onBack={vi.fn()} />);
    expect(card()).toHaveTextContent('Passedgateway 2.1.309 accepted this config');
    expect(card()).toHaveTextContent('Gateway warnings (2)');
    expect(card()).toHaveTextContent('Everyone (base) · notARealSetting · unknown to the apps gateway\'s bundled Claude Desktop schema (it may be newer). Sent to Claude Desktop as written.');
    expect(card()).toHaveTextContent('managed.policies[1].desktop.notARealSetting');
    expect(card()).toHaveTextContent('Claude Code settings outside a code: block do not reach the Code tab');
    expect(within(card()).getAllByRole('button', { name: /Go to setting/ })).toHaveLength(1);
    expect(saveBtn()).toBeEnabled();
  });

  test('a pass recorded before warnings existed shows no warnings block', () => {
    m.useDraftCheck.mockReturnValue(q(result('passed')));
    renderWithProviders(<Review v={view} onPublished={() => undefined} />);
    expect(card()).not.toHaveTextContent('Gateway warnings');
  });

  test('couldn\'t run: says why, offers Run again as the next step, no save', () => {
    m.useDraftCheck.mockReturnValue(q(result('error', { message: 'Docker isn\'t running on this machine. Start Docker Desktop and run the check again.' })));
    renderWithProviders(<Review v={view} onPublished={() => undefined} />);
    expect(card()).toHaveTextContent('The check didn\'t run.Docker isn\'t running on this machine.');
    expect(bar()).toHaveTextContent('The check didn\'t run. Docker isn\'t running on this machine.');
    expect(within(bar()).getByRole('button', { name: 'Run again' })).toBeEnabled();
    expect(saveBtn()).toBeNull();
  });

  test('deployed console: a check running in CodeBuild says so; the bar\'s button is busy and there\'s no save', () => {
    m.useDraftCheck.mockReturnValue(q(result('running', { message: 'Running in the console\'s build project, usually 1–3 min.' })));
    renderWithProviders(<Review v={view} onPublished={() => undefined} />);
    expect(card()).toHaveTextContent('Checking…Running in the console\'s build project, usually 1–3 min.');
    expect(within(bar()).getByRole('button', { name: 'Checking…' })).toBeDisabled();
    expect(within(card()).queryByRole('button', { name: 'Run again' })).toBeNull();
    expect(saveBtn()).toBeNull();
  });
  test('managed editing: the next step is Save new version; a failed save shows the error in the dialog and offers Retry', async () => {
    m.useDraftCheck.mockReturnValue(q(result('passed')));
    m.useDraftDiff.mockReturnValue(q({ draftId: 'd1', version: 3, stale: false, mode: 'managed', files: { config: 's3://cfg/gateway.yaml', template: { file: null, ok: false, reason: 'Managed editing saves gateway.yaml in S3 only. Run pull-config to bring this change into gateway.yaml.template before a laptop deploy.' } }, yaml: { added: 1, removed: 0, lines: [] }, clients: [], impact: { available: true, people: 0, moves: [] }, note: '' }));
    const { ApiError } = await import('@/lib/api');
    m.publishDraft.mockRejectedValue(new ApiError(502, { error: 'publish_failed', message: "Couldn't save the new version (S3: AccessDenied). Nothing changed; your draft is kept." }));
    renderWithProviders(<Review v={view} onPublished={() => undefined} />);
    expect(bar()).toHaveTextContent('Step 3 of 5 · Save it as a new version of gateway.yaml.');
    expect(within(bar()).getByRole('list', { name: 'Steps' })).toHaveTextContent('Step 3: Save version (next)');
    fireEvent.click(screen.getByRole('button', { name: 'Save new version…' }));
    const dlg = await screen.findByRole('alertdialog', { name: 'Save a new version of gateway.yaml?' });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Save new version' }));
    await waitFor(() => expect(within(dlg).getByRole('alert')).toHaveTextContent('S3: AccessDenied'));
    expect(within(dlg).getByRole('button', { name: 'Retry' })).toBeEnabled();
  });
  test('a serve_to_desktop draft: the change shows its gateway.yaml key, and Desktop sessions go Not sent → Sent', () => {
    m.useDraftCheck.mockReturnValue(q({ sha: 'x', result: null }));
    const none = { added: 0, removed: 0, lines: [] };
    m.useDraftDiff.mockReturnValue(q({ draftId: 'd1', version: 3, stale: false, mode: 'local', files: { config: '/x/gateway.yaml', template: { file: '/x/gateway.yaml.template', ok: true } }, yaml: { added: 1, removed: 0, lines: [] },
      clients: [{ policy: 'Everyone (base)', status: 'changed', desktop: none, code: none, desktopSessions: { gatewayVersion: '2.1.309', before: false, after: true } }], impact: { available: true, people: 0, moves: [] }, note: '' }));
    renderWithProviders(<Review v={{ ...view, changes: [{ policy: 'Everyone (base)', kind: 'set', key: 'extra.serve_to_desktop', after: true }] }} onPublished={() => undefined} />);
    const changes = screen.getByText('What changes').closest('section')!;
    expect(changes).toHaveTextContent('Claude Code settings in Desktop sessions');
    expect(changes).toHaveTextContent('serve_to_desktop');
    expect(changes).not.toHaveTextContent('extra.serve_to_desktop');
    const clients = screen.getByText('What clients receive').closest('section')!;
    expect(clients).not.toHaveTextContent('No client payload changes');
    expect(clients).toHaveTextContent('Everyone (base) · Claude Desktop Cowork (/managed/settings)gateway 2.1.309Not sent→becomesSent');
  });
  test('lint errors come first: no check is offered until they are fixed', () => {
    m.useDraftCheck.mockReturnValue(q({ sha: 'x', result: null }));
    renderWithProviders(<Review v={{ ...view, lints: [{ severity: 'error', message: 'Bad value', key: 'desktop.modelDiscoveryEnabled', policy: 1 } as never], errors: 1 }} onPublished={() => undefined} />);
    expect(screen.queryByRole('heading', { name: 'Gateway check' })).toBeNull();
    expect(screen.getByText('Fix before publishing')).toBeInTheDocument();
    expect(bar()).toHaveTextContent('1 error. Fix it before the gateway check can run.');
    expect(within(bar()).getByRole('list', { name: 'Steps' })).toHaveTextContent('Step 1: Edit (needs attention)');
    expect(saveBtn()).toBeNull();
  });
});
