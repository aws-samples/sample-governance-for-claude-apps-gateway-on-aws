// Vitest setup file (see vitest.config.ts). Runs before every test file:
//  - stubs SigV4 signing + credential providers so core/promql.ts never looks for AWS credentials
//  - fakes Date (not timers) at FIXED_NOW so parseRange / UTC-day math is deterministic
//  - clears the module-global TTL cache before each test
//  - exports installHarness() which injects the fake Aws + fetch through __setCtxForTests
import { vi, beforeAll, beforeEach, afterAll } from 'vitest';
import type { Aws } from '../../src/core/aws.js';
import { __setCtxForTests } from '../../src/core/ctx.js';
import { __clearCacheForTests } from '../../src/core/cache.js';
import { __clearInsightsFailuresForTests } from '../../src/core/logs.js';
import { __clearQueryRegistryForTests } from '../../src/core/query-registry.js';
import { __resetTelemetryForTests } from '../../src/core/telemetry.js';
import { makeFakeAws, insightsFromFixtures, type InsightsBackend, type AwsOverrides, type FakeAws } from './fakeAws.js';
import { makeFakeFetch, type PromResponder, type AdminResponder } from './fakeFetch.js';
import { loadRecordedAws, loadRecordedInsights, loadRecordedFetch, type RecordedAws, type RecordedInsights, type RecordedFetch } from './fixtures.js';
import { TEST_SETTINGS, FIXED_NOW } from './settings.js';

vi.mock('@smithy/signature-v4', () => ({ SignatureV4: class { sign(r: unknown) { return Promise.resolve(r); } } }));
vi.mock('@aws-sdk/credential-providers', () => ({
  fromIni: () => async () => ({ accessKeyId: 'x', secretAccessKey: 'y' }),
  fromNodeProviderChain: () => async () => ({ accessKeyId: 'x', secretAccessKey: 'y' }),
}));

beforeAll(() => { vi.useFakeTimers({ now: FIXED_NOW, toFake: ['Date'] }); });
afterAll(() => { vi.useRealTimers(); __setCtxForTests(null); });
beforeEach(() => {
  __clearCacheForTests(); __clearInsightsFailuresForTests(); __clearQueryRegistryForTests(); __resetTelemetryForTests();
  delete process.env.AWS_PROFILE; delete process.env.AWS_ACCESS_KEY_ID;
});

let recordedAws: RecordedAws | null = null, recordedInsights: RecordedInsights | null = null, recordedFetch: RecordedFetch | null = null;
const fixturesAws = () => (recordedAws ??= loadRecordedAws());
const fixturesInsights = () => (recordedInsights ??= loadRecordedInsights());
const fixturesFetch = () => (recordedFetch ??= loadRecordedFetch());

export interface HarnessOptions {
  /** Logs Insights backend. Default: recorded rows by exact query text. */
  insights?: InsightsBackend;
  /** Partial fetch behaviour; `prom`/`admin` default to recorded fixtures. */
  fetch?: { prom?: PromResponder; admin?: AdminResponder };
  /** Per-command overrides keyed `<client>.<CommandName>` or `<CommandName>`. */
  awsOverrides?: AwsOverrides;
  /** Override settings (e.g. configFile) for one test. */
  settings?: Partial<typeof TEST_SETTINGS>;
}

export interface Harness { aws: FakeAws; fetch: typeof fetch; settings: typeof TEST_SETTINGS }

/** Build the fake backends, install them as the process context and stub globalThis.fetch. Default = recorded fixtures. */
export function installHarness(opts: HarnessOptions = {}): Harness {
  const settings = { ...TEST_SETTINGS, ...(opts.settings ?? {}) };
  const aws = makeFakeAws({ insights: opts.insights ?? insightsFromFixtures(fixturesInsights()), fixtures: fixturesAws(), overrides: opts.awsOverrides });
  const fakeFetch = makeFakeFetch({ gatewayPublicUrl: settings.gatewayPublicUrl, fixtures: fixturesFetch(), prom: opts.fetch?.prom, admin: opts.fetch?.admin });
  __setCtxForTests({ aws: aws as unknown as Aws, s: settings });
  vi.stubGlobal('fetch', fakeFetch);
  return { aws, fetch: fakeFetch, settings };
}
