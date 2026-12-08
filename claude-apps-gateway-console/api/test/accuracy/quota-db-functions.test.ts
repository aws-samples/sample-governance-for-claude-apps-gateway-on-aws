// The database's own functions: the pause presets, the settings function (describe, set one preset, refuse anything
// else), the migration custom resource (applies, retries a waking cluster, gives up on real errors, ignores Delete),
// and the settings route's gating.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MIGRATIONS } from '../../src/core/quota/migrations.js';
import { estimateMonthlyUsd, PAUSE_PRESETS, presetOf, scalingFor } from '../../src/core/quota/db-presets.js';

describe('pause presets', () => {
  it('maps each preset to Aurora scaling and back', () => {
    expect(scalingFor('1h', 2)).toEqual({ MinCapacity: 0, MaxCapacity: 2, SecondsUntilAutoPause: 3600 });
    expect(scalingFor('5m', 4)).toEqual({ MinCapacity: 0, MaxCapacity: 4, SecondsUntilAutoPause: 300 });
    expect(scalingFor('never', 2)).toEqual({ MinCapacity: 0.5, MaxCapacity: 2 });
    for (const p of PAUSE_PRESETS) expect(presetOf(scalingFor(p, 2))).toBe(p);
    expect(presetOf({ MinCapacity: 0 })).toBe('5m');                      // Aurora's default interval
    expect(presetOf({ MinCapacity: 0, SecondsUntilAutoPause: 1234 })).toBeNull();
    expect(presetOf({ MinCapacity: 1 })).toBeNull();
  });
  it('estimates grow with the pause window and never is the most', () => {
    const e = PAUSE_PRESETS.map((p) => estimateMonthlyUsd(p, 0.12));
    for (let i = 1; i < e.length; i++) expect(e[i]).toBeGreaterThanOrEqual(e[i - 1]);
    expect(estimateMonthlyUsd('never', 0.12)).toBeCloseTo(730 * 0.5 * 0.12, 1);
  });
});

/* ---------- the settings function, with a fake RDS client ---------- */
const rdsSent: Array<{ name: string; input: any }> = [];
let cluster: any;
vi.mock('@aws-sdk/client-rds', async (orig) => {
  const real = await orig<typeof import('@aws-sdk/client-rds')>();
  return { ...real, RDSClient: class { async send(cmd: any) {
    rdsSent.push({ name: cmd.constructor.name, input: cmd.input });
    if (cmd.constructor.name === 'DescribeDBClustersCommand') return { DBClusters: [cluster] };
    return {};
  } } };
});

describe('db-settings function', () => {
  beforeEach(() => { rdsSent.length = 0; process.env.CONSOLE_DB_CLUSTER_ID = 'console-quota'; cluster = { DBClusterIdentifier: 'console-quota', Status: 'available', ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 2, SecondsUntilAutoPause: 3600 } }; });
  afterEach(() => { delete process.env.CONSOLE_DB_CLUSTER_ID; });
  it('describes the cluster with its preset', async () => {
    const { handler } = await import('../../src/db-settings.js');
    expect(await handler({ action: 'describe' })).toMatchObject({ ok: true, state: { clusterId: 'console-quota', preset: '1h', maxCapacity: 2 } });
  });
  it('sets a preset with one ModifyDBCluster that changes only the scaling, keeping the maximum', async () => {
    const { handler } = await import('../../src/db-settings.js');
    const r = await handler({ action: 'set', preset: '15m', actor: 'admin@example.com' });
    expect(r).toMatchObject({ ok: true, changed: true, state: { preset: '15m' } });
    const mod = rdsSent.filter((x) => x.name === 'ModifyDBClusterCommand');
    expect(mod).toHaveLength(1);
    expect(mod[0].input).toEqual({ DBClusterIdentifier: 'console-quota', ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 2, SecondsUntilAutoPause: 900 }, ApplyImmediately: true });
  });
  it('does nothing when the preset is already set, and refuses unknown presets, actions and a busy cluster', async () => {
    const { handler } = await import('../../src/db-settings.js');
    expect(await handler({ action: 'set', preset: '1h' })).toMatchObject({ ok: true, changed: false });
    expect(await handler({ action: 'set', preset: '2h' })).toMatchObject({ ok: false });
    expect(await handler({ action: 'set', preset: { DeletionProtection: false } })).toMatchObject({ ok: false });
    expect(await handler({ action: 'delete' })).toMatchObject({ ok: false });
    cluster.Status = 'modifying';
    expect(await handler({ action: 'set', preset: '4h' })).toMatchObject({ ok: false, message: expect.stringContaining('modifying') });
    expect(rdsSent.filter((x) => x.name === 'ModifyDBClusterCommand')).toHaveLength(0);
  });
});

/* ---------- the migration custom resource, with a fake Data API client ---------- */
const dataSent: string[] = [];
let script: Array<() => unknown> = [];
vi.mock('@aws-sdk/client-rds-data', async (orig) => {
  const real = await orig<typeof import('@aws-sdk/client-rds-data')>();
  return { ...real, RDSDataClient: class { async send(cmd: any) {
    dataSent.push(cmd.constructor.name === 'ExecuteStatementCommand' ? String(cmd.input.sql).trim().split(/\s+/).slice(0, 3).join(' ') : cmd.constructor.name);
    const next = script.shift();
    if (next) return next();
    if (cmd.constructor.name === 'BeginTransactionCommand') return { transactionId: 't' };
    if (cmd.constructor.name === 'ExecuteStatementCommand' && /max\(version\)/.test(cmd.input.sql)) return { formattedRecords: '[{"v":0}]' };
    return { formattedRecords: '[]' };
  } } };
});

describe('db-migrate custom resource', () => {
  const props = { ClusterArn: 'arn:aws:rds:us-east-1:111111111111:cluster:console-quota', SecretArn: 'arn:aws:secretsmanager:us-east-1:111111111111:secret:rds!cluster-x', Database: 'console' };
  beforeEach(() => { dataSent.length = 0; script = []; });
  it('applies every migration in a transaction on Create', async () => {
    const { handler } = await import('../../src/db-migrate.js');
    const r = await handler({ RequestType: 'Create', ResourceProperties: props });
    expect(r).toEqual({ PhysicalResourceId: 'quota-db-migrations-console', Data: { Applied: MIGRATIONS.map((m) => m.version).join(',') } });
    expect(dataSent[0]).toBe('create table if');                    // schema_migrations
    expect(dataSent).toContain('BeginTransactionCommand'); expect(dataSent).toContain('CommitTransactionCommand');
    expect(dataSent).toContain('insert into schema_migrations');
  });
  it('waits for a cluster that is still coming up, then applies', async () => {
    const { handler } = await import('../../src/db-migrate.js');
    const err = (name: string) => () => { const e = new Error(name); e.name = name; throw e; };
    script = [err('HttpEndpointNotEnabledException'), err('DatabaseUnavailableException')];
    const waits: number[] = [];
    const r = await handler({ RequestType: 'Update', PhysicalResourceId: 'p', ResourceProperties: props }, { sleep: async (ms) => { waits.push(ms); } });
    expect(r.PhysicalResourceId).toBe('p'); expect(waits).toEqual([10_000, 10_000]);
  });
  it('fails the deploy on a real error', async () => {
    const { handler } = await import('../../src/db-migrate.js');
    script = [() => { const e = new Error('permission denied for schema public'); e.name = 'DatabaseErrorException'; throw e; }];
    await expect(handler({ RequestType: 'Create', ResourceProperties: props }, { sleep: async () => {} })).rejects.toThrow(/permission denied/);
  });
  it('does nothing on Delete', async () => {
    const { handler } = await import('../../src/db-migrate.js');
    expect(await handler({ RequestType: 'Delete', PhysicalResourceId: 'p', ResourceProperties: props })).toEqual({ PhysicalResourceId: 'p' });
    expect(dataSent).toEqual([]);
  });
});

/* ---------- the settings route ---------- */
describe('GET/PUT /settings/database', () => {
  it('is gated by the feature and says when there is no database', async () => {
    const { installHarness } = await import('../harness/setup.js');
    const { dispatch } = await import('../../src/router.js');
    installHarness();
    const admin = { sub: 'sub-admin-0001', email: 'admin@example.com', 'cognito:username': 'admin', 'cognito:groups': ['console-admins'] };
    const call = (method: string, body?: unknown) => dispatch({ method, path: '/settings/database', query: {}, headers: {}, viewerIp: null, claims: admin, body }) as Promise<{ status: number; body: any }>;
    expect((await call('GET')).status).toBe(404);
    process.env.CONSOLE_QUOTA_REQUESTS = 'true';
    try {
      const r = await call('GET');
      expect(r.body).toMatchObject({ available: false });
      expect(r.body.presets.map((p: any) => p.preset)).toEqual([...PAUSE_PRESETS]);
      expect((await call('PUT', { preset: '1h' })).body).toMatchObject({ error: 'no_database' });
    } finally { delete process.env.CONSOLE_QUOTA_REQUESTS; }
  });
});
