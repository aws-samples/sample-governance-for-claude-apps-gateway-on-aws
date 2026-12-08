import { test, expect } from 'vitest';
import { legacyTarget, LEGACY_PATHS } from '../src/lib/legacy';

const SUB = '9478b418-0000-7000-8000-fb96981cad0a';

const CASES: Array<[string, string]> = [
  ['/monitoring?range=7d', '/activity/health?range=7d'],
  ['/logs?evt=auth.denied,access.denied&range=24h', '/activity/logs?evt=auth.denied,access.denied&range=24h'],
  ['/users?filter=outdated', '/access/people?filter=outdated'],
  ['/users?filter=outdated&range=7d', '/access/people?filter=outdated&range=7d'],
  [`/users?sub=${SUB}&range=7d`, `/access/people/${SUB}?range=7d`],
  ['/policies', '/access/policies'],
  ['/policies?policy=0&tab=surfaces', '/access/policies/0#desktop'],
  ['/policies?tab=payloads&payload=mcp', '/access/policies/0#mcp'],
  ['/policies?policy=2&tab=access&range=7d', '/access/policies/2?range=7d#summary'],
  ['/policies?policy=1', '/access/policies/1'],
  ['/policies?tab=tools', '/access/policies/0#tools'],
  ['/policies?tab=payloads&payload=code', '/access/policies/0#clients'],
  ['/signin?tab=network', '/access/network'],
  ['/signin?range=7d', '/access/sign-in?range=7d'],
  ['/desktop?policy=1', '/access/policies/1#desktop'],
  ['/desktop', '/clients/apps'],
  ['/models?model=claude-opus-5-5', '/spend/models/claude-opus-5-5'],
  ['/models', '/spend/models'],
  ['/quotas?period=weekly', '/spend/limits?period=weekly'],
  ['/deployment?v=abc&cmp=1', '/platform/deployment?v=abc&cmp=1'],
  ['/settings?tab=history&v=abc', '/platform/deployment?v=abc'],
  ['/settings?tab=yaml', '/platform/config#yaml'],
  ['/settings?tab=console', '/platform/config#console'],
  ['/settings?tab=gateway', '/platform/config#sections'],
  ['/settings', '/platform/config'],
  ['/client', '/access/policies/0#clients'],
  ['/client-experience?policy=1&tab=tools', '/access/policies/1#tools'],
  ['/client?tab=surfaces&range=7d', '/access/policies/0?range=7d#desktop'],
  ['/client-rollout', '/clients/apps'],
  ['/telemetry', '/clients/telemetry'],
  ['/admin-api', '/platform/admin-api'],
  ['/security', '/platform/security'],
  ['/usage', '/spend/usage'],
  ['/cost', '/spend/cost'],
  ['/nope', '/'],
];

for (const [from, to] of CASES) {
  test(`${from} → ${to}`, () => {
    const q = from.indexOf('?');
    const [p, s] = q >= 0 ? [from.slice(0, q), from.slice(q)] : [from, ''];
    expect(legacyTarget(p, s)).toBe(to);
  });
}

test('every legacy path maps somewhere other than /', () => {
  for (const p of LEGACY_PATHS) expect(legacyTarget(p, ''), p).not.toBe('/');
});
