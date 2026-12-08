// Settings the harness injects through __setCtxForTests. Values that appear inside recorded SDK inputs
// (cluster, logGroupName, StackName, UserPoolId, SecretId, Bucket) and fetch URLs (gatewayPublicUrl)
// MUST equal the recorded ones, so they are read from fixtures/_meta.json `settingsUsed` rather than
// hardcoded. configFile always points at the fixture copy of gateway.yaml (read from disk, no S3).
import path from 'node:path';
import type { Settings } from '../../src/core/env.js';
import { FIXTURES_DIR, loadMeta } from './fixtures.js';

const DEFAULTS: Settings = {
  region: 'us-east-1', gatewayStackName: 'ClaudeGatewayStack', gatewayName: 'claude-gateway', gatewayPublicUrl: 'https://gw.test',
  logGroup: '/claude-gateway/gateway', wafLogGroup: 'aws-waf-logs-claude-gateway', clientEventsLogGroup: '/claude-gateway/client-events', cognitoUserPoolId: 'us-east-1_TEST', cognitoAdminGroup: 'console-admins', cognitoViewerGroup: 'console-viewers',
  configS3Uri: 's3://cfg-bucket/gateway.yaml',
};

function fromMeta(): Partial<Settings> {
  try { const { profile: _p, configFile: _c, ...rest } = loadMeta().settingsUsed as unknown as Settings & { profile?: string }; void _p; void _c; return rest; }
  catch { return {}; }
}

// The directory snapshot stays in memory in tests (its S3 store has its own tests): the per-test S3 fakes don't model it.
export const TEST_SETTINGS: Settings = { ...DEFAULTS, ...fromMeta(), configFile: path.join(FIXTURES_DIR, 'gateway.yaml'), directoryStore: 'memory' };

/** 2026-10-03T20:30:00Z — the instant every test sees as `now` (Date is faked; timers are real). */
export const FIXED_NOW = Date.UTC(2026, 9, 3, 20, 30, 0);
