// The Data API executor: parameter mapping, named placeholders, JSON records, transactions, and the wait while a
// paused cluster resumes.
import { describe, expect, it } from 'vitest';
import { BeginTransactionCommand, CommitTransactionCommand, ExecuteStatementCommand, RollbackTransactionCommand } from '@aws-sdk/client-rds-data';
import { DataApiExecutor, DatabaseResuming, RESUME_WAIT_MS, parseRecords, toParameter } from '../../src/core/quota/db-dataapi.js';
import { json, paramNames } from '../../src/core/quota/sql.js';

const TARGET = { clusterArn: 'arn:aws:rds:us-east-1:111111111111:cluster:console', secretArn: 'arn:aws:secretsmanager:us-east-1:111111111111:secret:console-db-AbCdEf', database: 'console', region: 'us-east-1' };

type Sent = { name: string; input: Record<string, unknown> };
function fakeClient(script: Array<(input: Record<string, unknown>) => unknown> = []) {
  const sent: Sent[] = [];
  let i = 0;
  const client = { send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
    sent.push({ name: cmd.constructor.name, input: cmd.input });
    const fn = script[i++] ?? (() => ({ formattedRecords: '[]' }));
    return fn(cmd.input);
  } };
  return { client: client as unknown as ConstructorParameters<typeof DataApiExecutor>[0], sent };
}
const resuming = () => { const e = new Error('paused'); e.name = 'DatabaseResumingException'; throw e; };

describe('paramNames', () => {
  it('finds :params once each, in order, and ignores ::casts', () => {
    expect(paramNames('select :a, :b::jsonb, :a from t where x = :c::uuid and y::text = :b')).toEqual(['a', 'b', 'c']);
    expect(paramNames("select 'a:b' as s, now()::timestamptz")).toEqual([]);
  });
});

describe('toParameter', () => {
  it('maps null, booleans, integers, doubles, text and JSON', () => {
    expect(toParameter('n', null)).toEqual({ name: 'n', value: { isNull: true } });
    expect(toParameter('b', true)).toEqual({ name: 'b', value: { booleanValue: true } });
    expect(toParameter('i', 42)).toEqual({ name: 'i', value: { longValue: 42 } });
    expect(toParameter('d', 1.5)).toEqual({ name: 'd', value: { doubleValue: 1.5 } });
    expect(toParameter('s', 'x')).toEqual({ name: 's', value: { stringValue: 'x' } });
    expect(toParameter('j', json(['a', 'b']))).toEqual({ name: 'j', value: { stringValue: '["a","b"]' }, typeHint: 'JSON' });
  });
  it('parses JSON-formatted records and treats a missing field as no rows', () => {
    expect(parseRecords('[{"a":1},{"a":2}]')).toEqual([{ a: 1 }, { a: 2 }]);
    expect(parseRecords(undefined)).toEqual([]);
  });
});

describe('DataApiExecutor.query', () => {
  it('sends the statement with every named parameter, JSON-formatted, without a transaction id', async () => {
    const { client, sent } = fakeClient([() => ({ formattedRecords: '[{"n":2}]' })]);
    const db = new DataApiExecutor(client, TARGET);
    expect(await db.query('select count(*) as n from t where a = :a and b = :b::jsonb', { a: 'x', b: json({ k: 1 }) })).toEqual([{ n: 2 }]);
    expect(sent[0].name).toBe(ExecuteStatementCommand.name);
    expect(sent[0].input).toMatchObject({ resourceArn: TARGET.clusterArn, secretArn: TARGET.secretArn, database: 'console', formatRecordsAs: 'JSON' });
    expect(sent[0].input.parameters).toEqual([{ name: 'a', value: { stringValue: 'x' } }, { name: 'b', value: { stringValue: '{"k":1}' }, typeHint: 'JSON' }]);
    expect('transactionId' in sent[0].input).toBe(false);
  });
  it('refuses a statement with a parameter nobody supplied', async () => {
    const { client } = fakeClient();
    await expect(new DataApiExecutor(client, TARGET).query('select :a, :b', { a: 1 })).rejects.toThrow(/without a value: b/);
  });
  it('waits while the cluster resumes, then succeeds', async () => {
    const waits: number[] = [];
    const { client, sent } = fakeClient([resuming, resuming, () => ({ formattedRecords: '[{"ok":true}]' })]);
    const db = new DataApiExecutor(client, TARGET, undefined, async (ms) => { waits.push(ms); });
    expect(await db.query('select 1 as ok')).toEqual([{ ok: true }]);
    expect(sent.length).toBe(3); expect(waits).toEqual([1000, 1000]);
  });
  it('gives up after RESUME_WAIT_MS with a message the page can show', async () => {
    let clock = 0;
    const { client } = fakeClient(Array.from({ length: 50 }, () => resuming));
    const db = new DataApiExecutor(client, TARGET, undefined, async (ms) => { clock += ms; });
    const realNow = Date.now;
    Date.now = () => realNow() + clock;
    try { await expect(db.query('select 1')).rejects.toBeInstanceOf(DatabaseResuming); }
    finally { Date.now = realNow; }
    expect(clock).toBeGreaterThanOrEqual(RESUME_WAIT_MS - 1000);
  });
  it('rethrows other errors as they are', async () => {
    const { client } = fakeClient([() => { const e = new Error('syntax error at or near'); e.name = 'BadRequestException'; throw e; }]);
    await expect(new DataApiExecutor(client, TARGET).query('selec 1')).rejects.toThrow(/syntax error/);
  });
});

describe('DataApiExecutor.transaction', () => {
  it('begins, runs each statement with the transaction id, commits', async () => {
    const { client, sent } = fakeClient([() => ({ transactionId: 'tx-1' }), () => ({ formattedRecords: '[]' }), () => ({ formattedRecords: '[{"id":"a"}]' }), () => ({})]);
    const db = new DataApiExecutor(client, TARGET);
    const out = await db.transaction(async (tx) => { await tx.query('insert into t values (:v)', { v: 1 }); return tx.query('select id from t'); });
    expect(out).toEqual([{ id: 'a' }]);
    expect(sent.map((s) => s.name)).toEqual([BeginTransactionCommand.name, ExecuteStatementCommand.name, ExecuteStatementCommand.name, CommitTransactionCommand.name]);
    expect(sent[1].input.transactionId).toBe('tx-1'); expect(sent[2].input.transactionId).toBe('tx-1'); expect(sent[3].input.transactionId).toBe('tx-1');
  });
  it('rolls back when the work throws, and rethrows', async () => {
    const { client, sent } = fakeClient([() => ({ transactionId: 'tx-2' }), () => { throw new Error('boom'); }, () => ({})]);
    const db = new DataApiExecutor(client, TARGET);
    await expect(db.transaction(async (tx) => tx.query('select 1'))).rejects.toThrow('boom');
    expect(sent.map((s) => s.name)).toEqual([BeginTransactionCommand.name, ExecuteStatementCommand.name, RollbackTransactionCommand.name]);
  });
  it('joins an open transaction instead of nesting', async () => {
    const { client, sent } = fakeClient([() => ({ transactionId: 'tx-3' }), () => ({ formattedRecords: '[]' }), () => ({})]);
    const db = new DataApiExecutor(client, TARGET);
    await db.transaction(async (tx) => tx.transaction(async (inner) => inner.query('select 1')));
    expect(sent.filter((s) => s.name === BeginTransactionCommand.name).length).toBe(1);
    expect(sent.filter((s) => s.name === CommitTransactionCommand.name).length).toBe(1);
  });
});
