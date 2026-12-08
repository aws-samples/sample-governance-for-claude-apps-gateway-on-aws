// In-process stand-in for core/aws.ts `Aws`: the same getter names, each exposing `send(cmd)`.
// Logs Insights is answered by an `insights(query, from, to)` callback (recorded rows for L1, an
// evaluator over a synthetic log for L2); every other command is looked up in the recorded fixtures.
import type { Row } from '../../src/core/logs.js';
import { FixtureMiss, awsKey, revive, type RecordedAws, type RecordedInsights } from './fixtures.js';

export type InsightsBackend = (query: string, from: Date, to: Date) => Row[] | Promise<Row[]>;
/** Extra context handed to an override: for logs.GetQueryResultsCommand, the text of the query being polled. */
export interface OverrideCtx { queryString?: string }
/**
 * Keyed by `<client>.<CommandName>` or `<CommandName>`; receives the command input (+ ctx), returns the output
 * (or throws). Returning `undefined` means "no override for this call" and falls through to the default behaviour.
 */
export type AwsOverrides = Record<string, (input: unknown, ctx: OverrideCtx) => unknown>;

export interface FakeAwsOptions { insights: InsightsBackend; fixtures?: RecordedAws; overrides?: AwsOverrides }

export const CLIENT_NAMES = ['acm', 'bedrock', 'bedrockRuntime', 'budgets', 'cfn', 'codebuild', 'cw', 'logs', 'cognito', 'ce', 'ec2', 'ecr', 'ecs', 'elb', 'iam', 'lambda', 'pricing', 'rds', 'route53', 'secrets', 'quotas', 's3', 'waf'] as const;
export type ClientName = (typeof CLIENT_NAMES)[number];

interface Cmd { constructor: { name: string }; input: unknown }
export interface FakeClient { send(cmd: unknown): Promise<unknown> }
export type FakeAws = Record<ClientName, FakeClient>;

/** Row → Insights ResultField[] (what GetQueryResults returns). */
export const toResultFields = (rows: Row[]) => rows.map((r) => Object.entries(r).map(([field, value]) => ({ field, value })));

/** Mask time-dependent input values (ISO dates, epoch seconds/millis) so a recording made at another instant still matches. */
function maskTimes(v: unknown): unknown {
  if (typeof v === 'string') return /^\d{4}-\d{2}-\d{2}(T[\d:.]+Z)?$/.test(v) ? '<date>' : v;
  if (typeof v === 'number') return v >= 1e9 ? '<ts>' : v;
  if (Array.isArray(v)) return v.map(maskTimes);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, maskTimes(x)]));
  return v;
}

function materialise(client: string, commandName: string, raw: unknown): unknown {
  const o = raw as Record<string, unknown> | null;
  if (o && typeof o === 'object' && o.__error) {
    const e = o.__error as { name: string; message: string };
    const err = new Error(e.message); err.name = e.name; throw err;
  }
  if (client === 's3' && commandName === 'GetObjectCommand' && o && typeof o.body === 'string') {
    const body = o.body;
    return { Body: { transformToString: async () => body } };
  }
  return revive(raw);
}

function lookup(fixtures: RecordedAws, client: string, commandName: string, input: unknown): unknown {
  const store = fixtures[client] ?? {};
  const exact = awsKey(commandName, input);
  if (exact in store) return materialise(client, commandName, store[exact]);
  const masked = awsKey(commandName, maskTimes(input));
  for (const k of Object.keys(store)) {
    const i = k.indexOf(':');
    if (k.slice(0, i) !== commandName) continue;
    if (awsKey(commandName, maskTimes(JSON.parse(k.slice(i + 1)))) === masked) return materialise(client, commandName, store[k]);
  }
  const first = Object.keys(store).find((k) => k.startsWith(commandName + ':'));
  if (first) return materialise(client, commandName, store[first]);
  throw new FixtureMiss(`${client}.${commandName} ${JSON.stringify(input ?? {})}`);
}

export function makeFakeAws(opts: FakeAwsOptions): FakeAws {
  const fixtures = opts.fixtures ?? {};
  const overrides = opts.overrides ?? {};
  let counter = 0;
  const started = new Map<string, { queryString: string; from: Date; to: Date }>();

  const override = (client: string, cmd: Cmd) => overrides[`${client}.${cmd.constructor.name}`] ?? overrides[cmd.constructor.name];

  const logs: FakeClient = {
    async send(cmdU) {
      const cmd = cmdU as Cmd; const name = cmd.constructor.name;
      const ov = override('logs', cmd);
      if (ov) {
        const ctx: OverrideCtx = name === 'GetQueryResultsCommand' ? { queryString: started.get((cmd.input as { queryId: string }).queryId)?.queryString } : {};
        const r = ov(cmd.input, ctx); if (r !== undefined) return r;
      }
      if (name === 'StartQueryCommand') {
        const inp = cmd.input as { queryString: string; startTime: number; endTime: number };
        const queryId = 'q' + ++counter;
        started.set(queryId, { queryString: inp.queryString, from: new Date(inp.startTime * 1000), to: new Date(inp.endTime * 1000) });
        return { queryId };
      }
      if (name === 'GetQueryResultsCommand') {
        const q = started.get((cmd.input as { queryId: string }).queryId);
        if (!q) throw new Error('GetQueryResults for unknown queryId');
        return { status: 'Complete', results: toResultFields(await opts.insights(q.queryString, q.from, q.to)) };
      }
      if (name === 'FilterLogEventsCommand') {
        try { return lookup(fixtures, 'logs', name, cmd.input); } catch (e) { if (e instanceof FixtureMiss) return { events: [] }; throw e; }
      }
      return lookup(fixtures, 'logs', name, cmd.input);
    },
  };

  const generic = (client: ClientName): FakeClient => ({
    async send(cmdU) {
      const cmd = cmdU as Cmd;
      // Only when the test doesn't answer per group itself.
      if (client === 'cognito' && cmd.constructor.name === 'ListGroupsCommand' && !overrides['cognito.ListUsersInGroupCommand']) return groupsWithMembers(cmd);
      const ov = override(client, cmd); if (ov) { const r = ov(cmd.input, {}); if (r !== undefined) return r; }
      if (client === 'cognito') { const r = await cognitoDerived(cmd); if (r !== undefined) return r; }
      return lookup(fixtures, client, cmd.constructor.name, cmd.input);
    },
  });
  // The directory is read per group (ListGroups + ListUsersInGroup, core/directory.ts). Tests and recordings describe
  // membership per person (AdminListGroupsForUser), so derive the per-group answers from that unless a test gives
  // its own; ListGroups also lists every group someone is in, as Cognito would.
  const cognitoCall = async (name: string, input: Record<string, unknown>) => {
    const c = { constructor: { name }, input } as Cmd;
    const ov = override('cognito', c); if (ov) { const r = await ov(input, {}); if (r !== undefined) return r as Record<string, unknown>; }
    try { return lookup(fixtures, 'cognito', name, input) as Record<string, unknown>; } catch (e) { if (e instanceof FixtureMiss) return null; throw e; }
  };
  const membership = async () => {
    const users = ((await cognitoCall('ListUsersCommand', { Limit: 60 }))?.Users ?? []) as Array<{ Username: string }>;
    const out = new Map<string, string[]>();
    for (const u of users) out.set(u.Username, (((await cognitoCall('AdminListGroupsForUserCommand', { Username: u.Username }))?.Groups ?? []) as Array<{ GroupName: string }>).map((g) => g.GroupName));
    return { users, out };
  };
  const cognitoDerived = async (cmd: Cmd): Promise<unknown> => {
    const name = cmd.constructor.name;
    if (name === 'ListUsersInGroupCommand') {
      const { users, out } = await membership();
      const g = (cmd.input as { GroupName: string }).GroupName;
      return { Users: users.filter((u) => out.get(u.Username)?.includes(g)) };
    }
    return undefined;
  };
  const groupsWithMembers = async (cmd: Cmd) => {
    const base = await cognitoCall('ListGroupsCommand', cmd.input as Record<string, unknown>);
    const listed = ((base?.Groups ?? []) as Array<{ GroupName: string }>);
    if (base?.NextToken) return base; // the extras go on the last page
    const { out } = await membership();
    const extra = [...new Set([...out.values()].flat())].filter((g) => !listed.some((x) => x.GroupName === g)).map((GroupName) => ({ GroupName }));
    return { ...(base ?? {}), Groups: [...listed, ...extra] };
  };

  const out = {} as FakeAws;
  for (const c of CLIENT_NAMES) out[c] = c === 'logs' ? logs : generic(c);
  return out;
}

/** Insights backend that replays recorded rows by exact query text; unknown query → FixtureMiss. */
export function insightsFromFixtures(recorded: RecordedInsights): InsightsBackend {
  return (query) => {
    const rows = recorded[query];
    if (!rows) throw new FixtureMiss(`insights query not recorded:\n${query}`);
    return rows;
  };
}
