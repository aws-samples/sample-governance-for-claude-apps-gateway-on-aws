// The Build tab: one action (the flow bar's filled button is the next step), steps as they
// run, a failure naming the step with Retry and "nothing was pushed", Deploy for a built tag (confirm, rollout
// steps, rollback, one at a time, the shell fallback), one build at a time, and no Build or Deploy button for viewers.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { ConfigVersion } from '@/lib/api';
import type { BuildJob, BuildStep } from '@/lib/builds';
import { BuildPane } from '@/components/BuildPane';
import type { DeployRun, DeployStatus } from '@/lib/deploys';
import { q, renderWithProviders } from '../utils';

const b = vi.hoisted(() => ({ useBuilds: vi.fn(), useVersionBuild: vi.fn(), startBuild: vi.fn() }));
vi.mock('@/lib/builds', async (orig) => ({ ...(await orig<typeof import('@/lib/builds')>()), ...b }));
const a = vi.hoisted(() => ({ useIsAdmin: vi.fn() }));
vi.mock('@/lib/access', async (orig) => ({ ...(await orig<typeof import('@/lib/access')>()), ...a }));
const m = vi.hoisted(() => ({ useApi: vi.fn() }));
vi.mock('@/lib/api', async (orig) => ({ ...(await orig<typeof import('@/lib/api')>()), ...m }));
const dp = vi.hoisted(() => ({ useDeploys: vi.fn(), startDeploy: vi.fn() }));
vi.mock('@/lib/deploys', async (orig) => ({ ...(await orig<typeof import('@/lib/deploys')>()), ...dp }));
const MANUAL = ['aws cloudformation update-stack --region us-east-1 --stack-name ClaudeGatewayStack --use-previous-template \\', '  --parameters ParameterKey=ImageTag,ParameterValue=<tag> ParameterKey=BootstrapVersion,UsePreviousValue=true'];
const deploys = (o: Partial<DeployStatus> = {}): DeployStatus => ({ available: true, reason: null, stack: { name: 'ClaudeGatewayStack', status: 'UPDATE_COMPLETE', imageTag: '2.1.274-3c63bbc1a24d', parameterized: true, updatedAt: null }, latest: null, recent: [], manual: MANUAL, ...o });
const runOf = (o: Partial<DeployRun>): DeployRun => ({ token: 'console-deploy-1', byConsole: true, state: 'in_progress', from: '2.1.274-3c63bbc1a24d', to: '2.1.274-4c19e0a2b7d1', versionId: 'vNEW', by: 'a@b.c', startedAt: '2026-10-05T19:58:00Z', endedAt: null, message: null, rollingBack: false, tasks: { running: 1, desired: 2, pending: 1, rollout: 'IN_PROGRESS', taskDefinition: 'td:14' },
  steps: [{ name: 'request', label: 'Stack update started', status: 'done', detail: null }, { name: 'taskdef', label: 'New task definition with this image', status: 'done', detail: null }, { name: 'tasks', label: 'New tasks start and pass health checks', status: 'running', detail: '1 of 2 new tasks running, 1 starting' }, { name: 'finish', label: 'Old tasks stopped, update complete', status: 'waiting', detail: null }], ...o });
const BUILT = { imageTag: '2.1.274-4c19e0a2b7d1', builtAt: '2026-10-05T19:55:00Z' };

const version: ConfigVersion = { versionId: 'vNEW', uploadedAt: '2026-10-05T19:46:00Z', size: 9000, isLatest: true, sha256: '4c19e0a2b7d1'.padEnd(64, '0'), hash12: '4c19e0a2b7d1', imageTag: null, builtAt: null, taskDefRevisions: [], deployedAt: null, running: false, saved: null, summary: { models: [], availableModels: [], allowCidrs: [], policies: 1, admin: true, upstreams: [] } };
const LABELS: Record<string, string> = { config: 'Read the saved config', exists: 'Already built?', check: 'Check config with the gateway', binary: 'Gateway binary', build: 'Build image', push: 'Push to ECR', record: 'Record the tag on the saved version' };
const steps = (s: Record<string, BuildStep['status']>, detail: Record<string, string> = {}): BuildStep[] => Object.keys(LABELS).map((name) => ({ name: name as BuildStep['name'], label: LABELS[name], status: s[name] ?? 'waiting', detail: detail[name] ?? null }));
const job = (o: Partial<BuildJob>): BuildJob => ({ id: 'p:b1', runner: 'codebuild', mode: 'build', status: 'running', versionId: 'vNEW', startedBy: 'a@b.c', startedAt: '2026-10-05T19:50:00Z', endedAt: null, tag: '2.1.274-4c19e0a2b7d1', outcome: null, steps: steps({}), failedStep: null, error: null, logUrl: 'https://console.aws.amazon.com/cloudwatch/x', log: [], deploy: null, ...o });
const DEPLOY = { tag: '2.1.274-4c19e0a2b7d1', commands: ['set -a; source .env; set +a', 'npx cdk deploy ClaudeGatewayStack --require-approval never -c imageReady=true -c imageTag=2.1.274-4c19e0a2b7d1 \\'] };

beforeEach(() => {
  a.useIsAdmin.mockReturnValue(true);
  m.useApi.mockReturnValue(q({ gatewayVersion: '2.1.274' }));
  b.useBuilds.mockReturnValue(q({ available: true, runner: 'codebuild', current: null, recent: [] }));
  b.useVersionBuild.mockReturnValue(q({ available: true, job: null, deploy: null }));
  b.startBuild.mockReset().mockResolvedValue(job({}));
  dp.useDeploys.mockReturnValue(q(deploys()));
  dp.startDeploy.mockReset().mockResolvedValue({ status: deploys(), record: {} });
});

describe('BuildPane', () => {
  test('a saved version without an image explains what Build does and starts it', () => {
    renderWithProviders(<BuildPane e={version} />);
    expect(screen.getByText(/isn't in an image yet/)).toHaveTextContent('makes the image 2.1.274-4c19e0a2b7d1. Nothing changes for people until it\'s deployed.');
    fireEvent.click(screen.getByRole('button', { name: 'Build image' }));
    expect(b.startBuild).toHaveBeenCalledWith('vNEW');
  });

  test('a running build shows its steps and can\'t be started twice', () => {
    b.useVersionBuild.mockReturnValue(q({ available: true, job: job({ steps: steps({ config: 'done', exists: 'done', check: 'done', binary: 'running' }, { check: 'gateway 2.1.274 accepted the config' }) }), deploy: null }));
    renderWithProviders(<BuildPane e={version} />);
    const list = screen.getByRole('list', { name: 'Build steps' });
    const items = within(list).getAllByRole('listitem');
    expect(items[2]).toHaveTextContent('Check config with the gatewaygateway 2.1.274 accepted the configdone');
    expect(items[3]).toHaveTextContent('Gateway binaryrunning');
    expect(items[6]).toHaveTextContent('waiting');
    expect(screen.getByRole('button', { name: 'Building…' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'View build log' })).toHaveAttribute('href', 'https://console.aws.amazon.com/cloudwatch/x');
  });

  test('a failure names the step, says nothing was pushed, and offers Retry', () => {
    b.useVersionBuild.mockReturnValue(q({ available: true, job: job({ status: 'failed', outcome: 'failed', failedStep: 'build', error: 'docker build failed: ERROR: failed to solve', steps: steps({ config: 'done', exists: 'done', check: 'done', binary: 'done', build: 'failed' }) }), deploy: null }));
    renderWithProviders(<BuildPane e={version} />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Build image failed. docker build failed: ERROR: failed to solve');
    expect(alert).toHaveTextContent('Nothing was pushed.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry build' }));
    expect(b.startBuild).toHaveBeenCalledWith('vNEW');
  });

  test('a rejected config sends you to a new draft', () => {
    b.useVersionBuild.mockReturnValue(q({ available: true, job: job({ status: 'failed', outcome: 'failed', failedStep: 'check', error: 'rejected', steps: steps({ config: 'done', exists: 'done', check: 'failed' }) }), deploy: null }));
    renderWithProviders(<BuildPane e={version} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Check config with the gateway failed. The gateway rejected this config. Fix it in a new draft.');
  });

  test('once built, Deploy asks first, names what it replaces, and starts the roll for this version', async () => {
    b.useVersionBuild.mockReturnValue(q({ available: true, job: job({ status: 'succeeded', outcome: 'built', steps: steps({ config: 'done', exists: 'done', check: 'done', binary: 'done', build: 'done', push: 'done', record: 'done' }), deploy: DEPLOY }), deploy: DEPLOY }));
    renderWithProviders(<BuildPane e={version} />);
    expect(screen.getByText('Built')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Build image|Retry/ })).toBeNull();
    expect(screen.getByText(/Replaces/)).toHaveTextContent('Replaces 2.1.274-3c63bbc1a24d. Rolls back by itself');
    // The same roll for a shell, with this tag filled in.
    expect(screen.getByText(/ParameterValue=2\.1\.274-4c19e0a2b7d1/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Build and deploy progress' })).toHaveTextContent('Step 5 of 5 · Deploy 2.1.274-4c19e0a2b7d1.');
    fireEvent.click(screen.getByRole('button', { name: 'Deploy to the gateway…' }));
    const dlg = await screen.findByRole('alertdialog', { name: 'Deploy 2.1.274-4c19e0a2b7d1?' });
    expect(dlg).toHaveTextContent('rolls back to 2.1.274-3c63bbc1a24d by itself');
    expect(dp.startDeploy).not.toHaveBeenCalled();
    fireEvent.click(within(dlg).getByRole('button', { name: 'Deploy' }));
    await vi.waitFor(() => expect(dp.startDeploy).toHaveBeenCalledWith('vNEW'));
  });
  test('a deploy of this version shows its steps and live task counts, and blocks a second one', () => {
    dp.useDeploys.mockReturnValue(q(deploys({ latest: runOf({}) })));
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT }} />);
    expect(screen.getByText('Deploying', { selector: '.chip' })).toBeInTheDocument();
    const items = within(screen.getByRole('list', { name: 'Deploy steps' })).getAllByRole('listitem');
    expect(items[2]).toHaveTextContent('New tasks start and pass health checks1 of 2 new tasks running, 1 startingrunning');
    // The bar says which step runs; its button is busy, so a second deploy can't start.
    expect(screen.getByRole('region', { name: 'Build and deploy progress' })).toHaveTextContent('Deploying 2.1.274-4c19e0a2b7d1 · New tasks start and pass health checks.');
    expect(screen.getByRole('button', { name: /Deploying/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Deploy to/ })).toBeNull();
  });
  test('a rolled-back deploy says why, that the old image keeps running, and offers Deploy again', () => {
    dp.useDeploys.mockReturnValue(q(deploys({ latest: runOf({ state: 'failed', rollingBack: true, endedAt: new Date().toISOString(), message: 'ECS Deployment Circuit Breaker was triggered', tasks: null }) })));
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT }} />);
    expect(screen.getByText('Deploy failed')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Rolled back. ECS Deployment Circuit Breaker was triggered2.1.274-3c63bbc1a24d keeps running.');
    expect(screen.getByRole('button', { name: 'Deploy again…' })).toBeEnabled();
  });
  test('another version deploying blocks Deploy here', () => {
    dp.useDeploys.mockReturnValue(q(deploys({ latest: runOf({ to: '2.1.274-aaaaaaaaaaaa', versionId: 'vOTHER' }) })));
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT }} />);
    expect(screen.getByRole('region', { name: 'Build and deploy progress' })).toHaveTextContent('One deploy runs at a time. The gateway is moving to 2.1.274-aaaaaaaaaaaa.');
    expect(screen.getByRole('button', { name: 'Deploy to the gateway…' })).toBeDisabled();
  });
  test('when the Admin Center can\'t deploy, it says why and opens the shell commands', () => {
    dp.useDeploys.mockReturnValue(q(deploys({ available: false, reason: 'The gateway stack predates Admin Center deploys (no ImageTag parameter).' })));
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT }} />);
    expect(screen.getByText(/predates Admin Center deploys/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Deploy/ })).toBeNull();
    expect(screen.getByText('Deploy from a shell instead').closest('details')).toHaveAttribute('open');
  });
  test('the running version just says so', () => {
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT, imageTag: '2.1.274-3c63bbc1a24d', running: true }} />);
    expect(screen.getByText('This image is running.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Deploy/ })).toBeNull();
  });
  test('the running version offers Rebuild, which asks first and builds it again under a new tag', async () => {
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT, imageTag: '2.1.274-3c63bbc1a24d', runningTag: '2.1.274-3c63bbc1a24d', running: true }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild image…' }));
    const dlg = await screen.findByRole('alertdialog', { name: 'Rebuild this version\'s image?' });
    expect(dlg).toHaveTextContent('2.1.274-r<N>-3c63bbc1a24d');
    expect(b.startBuild).not.toHaveBeenCalled();
    fireEvent.click(within(dlg).getByRole('button', { name: 'Rebuild image' }));
    await vi.waitFor(() => expect(b.startBuild).toHaveBeenCalledWith('vNEW', { rebuild: true }));
  });
  test('a rebuild of the running version is offered for Deploy, naming the image that runs', async () => {
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT, imageTag: '2.1.274-r2-3c63bbc1a24d', runningTag: '2.1.274-3c63bbc1a24d', running: true }} />);
    expect(screen.getByRole('region', { name: 'Build and deploy progress' })).toHaveTextContent('A rebuild of this version is ready: 2.1.274-r2-3c63bbc1a24d.');
    expect(screen.queryByText('This image is running.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Deploy the rebuild…' }));
    const dlg = await screen.findByRole('alertdialog', { name: 'Deploy 2.1.274-r2-3c63bbc1a24d?' });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Deploy' }));
    await vi.waitFor(() => expect(dp.startDeploy).toHaveBeenCalledWith('vNEW'));
  });
  test('view-only people get no Rebuild', () => {
    a.useIsAdmin.mockReturnValue(false);
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT, imageTag: '2.1.274-3c63bbc1a24d', runningTag: '2.1.274-3c63bbc1a24d', running: true }} />);
    expect(screen.queryByRole('button', { name: /Rebuild/ })).toBeNull();
  });

  test('another version building blocks Build here', () => {
    b.useBuilds.mockReturnValue(q({ available: true, runner: 'codebuild', current: job({ versionId: 'vOTHER', tag: '2.1.274-aaaaaaaaaaaa' }), recent: [] }));
    renderWithProviders(<BuildPane e={version} />);
    expect(screen.getByText(/Another version is building now/)).toHaveTextContent('(2.1.274-aaaaaaaaaaaa). One build runs at a time.');
    expect(screen.getByRole('button', { name: 'Build image' })).toBeDisabled();
  });

  test('view-only people see the status, not the action', () => {
    a.useIsAdmin.mockReturnValue(false);
    b.useVersionBuild.mockReturnValue(q({ available: true, job: job({}), deploy: null }));
    renderWithProviders(<BuildPane e={version} />);
    expect(screen.getByRole('list', { name: 'Build steps' })).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
  test('view-only people see a built version is not running, without Deploy or the shell commands', () => {
    a.useIsAdmin.mockReturnValue(false);
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT }} />);
    expect(screen.getByText('Not running. The admin deploys it.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('Deploy from a shell instead')).toBeNull();
  });

  test('after a rebuild is deployed, the earlier image of the same version can be deployed again from its images', async () => {
    const r1 = '2.1.274-3c63bbc1a24d', r2 = '2.1.274-r2-3c63bbc1a24d';
    const images = [
      { tag: r2, pushedAt: '2026-11-16T12:00:00Z', gatewayVersion: '2.1.274', pinned: true, running: true },
      { tag: r1, pushedAt: '2026-10-01T12:00:00Z', gatewayVersion: '2.1.274', pinned: true, running: false },
    ];
    dp.useDeploys.mockReturnValue(q(deploys({ stack: { name: 'ClaudeGatewayStack', status: 'UPDATE_COMPLETE', imageTag: r2, parameterized: true, updatedAt: null } })));
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT, imageTag: r2, runningTag: r2, running: true, images }} />);
    const list = screen.getByRole('list', { name: 'Images of this version' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent(`${r2}Runninggateway 2.1.274`);
    expect(within(rows[0]).queryByRole('button')).toBeNull();
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Deploy this image…' }));
    const dlg = await screen.findByRole('alertdialog', { name: `Deploy ${r1}?` });
    fireEvent.click(within(dlg).getByRole('button', { name: 'Deploy' }));
    await vi.waitFor(() => expect(dp.startDeploy).toHaveBeenCalledWith('vNEW', r1));
  });
  test('built only on another gateway version: Build on the pinned one; that image is listed and can be deployed', async () => {
    m.useApi.mockReturnValue(q({ gatewayVersion: '2.1.274', buildVersion: '2.1.300' }));
    const old = { tag: '2.1.274-4c19e0a2b7d1', pushedAt: '2026-10-05T19:55:00Z', gatewayVersion: '2.1.274', pinned: false, running: true };
    renderWithProviders(<BuildPane e={{ ...version, imageTag: null, runningTag: old.tag, running: true, images: [old] }} />);
    expect(screen.getByRole('region', { name: 'Build and deploy progress' })).toHaveTextContent(`Build this version on gateway 2.1.300. It runs as ${old.tag} on gateway 2.1.274; the build checks it with 2.1.300 and pushes 2.1.300-4c19e0a2b7d1.`);
    fireEvent.click(screen.getByRole('button', { name: 'Build image' }));
    expect(b.startBuild).toHaveBeenCalledWith('vNEW');
    expect(within(screen.getByRole('list', { name: 'Images of this version' })).getByRole('listitem')).toHaveTextContent('gateway 2.1.274 (builds use 2.1.300)');
  });
  test('no build path: says why, and a version built elsewhere can still be deployed', () => {
    b.useVersionBuild.mockReturnValue(q({ available: false, reason: 'The Admin Center has no build path.', job: null, deploy: DEPLOY }));
    renderWithProviders(<BuildPane e={{ ...version, ...BUILT }} />);
    expect(screen.getByText(/Built as/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deploy to the gateway…' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Build image' })).toBeNull();
  });
});
