// Network page: per-rule matches and "your clients" — an IP that also sent a signed-in request, or our own
// user agent — so a count-mode rule that would hit them is flagged before it's enforced.
import { describe, expect, it } from 'vitest';
import { edgeSummary } from '../../src/routes/network.js';
import type { EdgeEvent } from '../../src/routes/edge.js';

const ev = (o: Partial<EdgeEvent>): EdgeEvent => ({
  ts: '2026-10-05T10:00:00.000Z', ip: '203.0.113.9', country: 'US', method: 'GET', path: '/', query: null, host: null,
  action: 'ALLOW', rule: null, counted: [], ua: null, tool: { name: 'curl', kind: 'library' }, signedIn: false, apiKey: false,
  ja4: null, requestId: null, headers: [], ...o,
});

describe('edgeSummary', () => {
  it('counts matches per rule and flags the ones from your own clients', () => {
    const events = [
      ev({ ip: '198.51.100.7', signedIn: true, path: '/v1/messages', tool: { name: 'Claude Desktop', kind: 'ours' } }),
      ev({ ip: '198.51.100.7', method: 'HEAD', path: '/api/hello', action: 'COUNT', counted: ['UnknownPath'], ua: 'Bun/1.4.3', tool: { name: 'Bun', kind: 'library' } }),
      ev({ path: '/.env', action: 'COUNT', counted: ['UnknownPath'] }),
      ev({ ip: '192.0.2.1', action: 'BLOCK', rule: 'AwsIpReputation', country: 'BG' }),
    ];
    const s = edgeSummary(events, ['AwsIpReputation', 'UnknownPath', 'AwsAnonymousIp']);
    expect(s).toMatchObject({ requests: 4, ips: 3, blocked: 1, wouldBlock: 2, wouldBlockOwn: 1 });
    expect(s.rules.UnknownPath).toMatchObject({ matched: 2, ips: 2, ownMatches: 1, ownPaths: [{ v: 'HEAD /api/hello', n: 1 }], ownTools: [{ v: 'Bun/1.4.3', n: 1 }] });
    expect(s.rules.AwsIpReputation).toMatchObject({ matched: 1, ownMatches: 0 });
    expect(s.rules.AwsAnonymousIp.matched).toBe(0);
    expect(s.topIps.find((x) => x.ip === '198.51.100.7')).toMatchObject({ n: 2, ours: true });
    expect(s.countries[0]).toEqual({ v: 'US', n: 3 });
  });
});

import { binOf, binStarts, productOf, routeLabel } from '../../src/routes/network-insights.js';
describe('network insights helpers', () => {
  it('picks a bin per window and lists every bin start, empty ones included', () => {
    const to = new Date('2026-10-06T00:00:00Z');
    expect(binOf(new Date(to.getTime() - 3600e3), to).lit).toBe('1m');
    expect(binOf(new Date(to.getTime() - 6 * 3600e3), to).lit).toBe('5m');
    expect(binOf(new Date(to.getTime() - 24 * 3600e3), to).lit).toBe('15m');
    expect(binOf(new Date(to.getTime() - 7 * 86400e3), to).lit).toBe('1h');
    expect(binOf(new Date(to.getTime() - 30 * 86400e3), to).lit).toBe('6h');
    expect(binStarts(new Date('2026-10-05T22:30:00Z'), to, 3600e3)).toEqual(['2026-10-05T22:00:00.000Z', '2026-10-05T23:00:00.000Z']);
  });
  it('names the Claude product from the user agent', () => {
    const t = (ua: string | null, path = '/v1/messages', name = '') => productOf({ ua, path, tool: { name, kind: 'library' } });
    expect(t('claude-cli/2.1.284 (external, local-agent, agent-sdk/0.3.284)')).toBe('cowork');
    expect(t('claude-cli/2.1.284 (external, cli)')).toBe('code');
    expect(t('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Claude/2.16120.0 Chrome')).toBe('desktop');
    expect(t('OTel-OTLP-Exporter-JavaScript/0.208.0', '/v1/logs')).toBe('telemetry');
    expect(t('node', '/v1/organizations/spend_limits', 'Admin Center (admin API)')).toBe('console');
    expect(t('curl/8.7.1', '/.env')).toBe('other');
  });
  it('labels gateway routes and nothing else', () => {
    expect(routeLabel('/v1/messages')).toBe('Model calls');
    expect(routeLabel('/v1/messages/count_tokens')).toMatch(/Token estimates/);
    expect(routeLabel('/oauth/token')).toBe('Token refresh');
    expect(routeLabel('/user/bootstrap')).toBe('Desktop configuration');
    // Gateway 2.1.309 routes the WAF allows: Claude Code's usage view and the Deny button on the sign-in page.
    expect(routeLabel('/api/oauth/usage')).toBe('Usage and limits (Claude Code)');
    expect(routeLabel('/api/hello')).toBe('Client probe');
    expect(routeLabel('/device/deny')).toBe('Device sign-in');
    expect(routeLabel('/api/oauth/usage/x')).toBeNull();
    expect(routeLabel('/.env')).toBeNull();
    expect(routeLabel('/actuator/health')).toBeNull();
  });
});
