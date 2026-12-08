// Network page pieces: the timeline focuses one bin (and clears it), and the request map says when there's no WAF
// log for the window instead of showing zeros.
import { describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Timeline } from '@/components/network/Timeline';
import { RequestMap } from '@/components/network/RequestMap';
import { timeTicks, tickLabel, type NetworkResp, type TimelineResp } from '@/lib/network';
import { renderWithProviders } from '../utils';

const t: TimelineResp = { range: { from: '2026-10-05T01:00:00.000Z', to: '2026-10-05T04:00:00.000Z' }, bin: '1h', binMs: 3600e3, bins: [
  { t: '2026-10-05T01:00:00.000Z', model: 6, refused: 6, capped: 0 }, { t: '2026-10-05T02:00:00.000Z', model: 89, refused: 6, capped: 0 }, { t: '2026-10-05T03:00:00.000Z', model: 0, refused: 254, capped: 0 }] };

describe('Timeline', () => {
  it('focuses a bin on click, names the busiest refusals, and clears with Whole range', async () => {
    const onFocus = vi.fn();
    const { rerender } = renderWithProviders(<Timeline t={t} focus={null} onFocus={onFocus} />);
    expect(screen.getByText(/busiest refusals 03:00/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^10-05 02:00–03:00 UTC: 89 model calls, 6 refused/ }));
    expect(onFocus).toHaveBeenCalledWith({ from: '2026-10-05T02:00:00.000Z', to: '2026-10-05T03:00:00.000Z' });
    rerender(<Timeline t={t} focus={{ from: '2026-10-05T02:00:00.000Z', to: '2026-10-05T03:00:00.000Z' }} onFocus={onFocus} />);
    expect(screen.getByRole('button', { name: /^10-05 02:00–03:00 UTC/ })).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(screen.getByRole('button', { name: 'Whole range' }));
    expect(onFocus).toHaveBeenLastCalledWith(null);
  });
});

describe('time axis ticks', () => {
  const starts = (from: string, n: number, ms: number) => Array.from({ length: n }, (_, i) => new Date(Date.parse(from) + i * ms).toISOString());
  it('puts ticks on round clock times, with the date at UTC midnight', () => {
    const day = starts('2026-10-05T02:45:00.000Z', 96, 900e3); // 24h of 15-minute bins from an odd start
    const ticks = timeTicks(day, 900e3, 10);
    expect(ticks.map(tickLabel)).toEqual(['03:00', '06:00', '09:00', '12:00', '15:00', '18:00', '21:00', '10-06']);
  });
  it('a week of hourly bins ticks once a day', () => {
    const week = starts('2026-09-29T03:00:00.000Z', 168, 3600e3);
    expect(timeTicks(week, 3600e3, 10).map(tickLabel)).toEqual(['09-30', '10-01', '10-02', '10-03', '10-04', '10-05', '10-06']);
  });
});

const net = {
  range: { from: '', to: '' },
  path: {
    internet: { requests: 2000, ips: 61, countries: 5, top: { v: 'US', n: 1994 } }, waf: { blocked: 5, wouldBlock: 104, wouldBlockOwn: 4, counting: 3 },
    alb: { scheme: 'internet-facing', ingress: ['0.0.0.0/0'], listeners: [{ port: 443, protocol: 'HTTPS' }], targets: [{ id: 'a', state: 'healthy' }, { id: 'b', state: 'healthy' }], healthy: 2 },
    gateway: { refusedBeforeSignIn: 893, missingToken: 865, invalidToken: 28, answered: 627, rejectedAfterSignIn: 16, notAllowed: 16, overCap: 4, people: 2, allow: ['0.0.0.0/0'], drift: 0 },
    tasks: { running: 2, desired: 2, modelRequests: 643, publicIp: true, subnets: 2 }, upstream: { errors: 0, p50: 3650, p95: 21000, models: 4 }, edge: { tokenShare: 0.79 },
  },
  egress: [{ service: 'bedrock-runtime', label: 'Bedrock (model calls)', via: 'endpoint' }, { service: 'cognito-idp', label: 'Cognito (sign-in)', via: 'internet' }, { service: 'logs', label: 'CloudWatch Logs', via: 'endpoint' }],
  endpoints: [], nat: 0, subnets: [], taskIngress: [], upstream: { label: 'Bedrock', provider: 'bedrock', region: 'us-east-1', via: 'endpoint', count: 1 }, signIn: { host: null, provider: 'Cognito' },
  waf: { name: 'w', defaultAction: 'allow', rules: [{ name: 'AwsIpReputation', label: 'IP reputation', priority: 0, mode: 'block', kind: 'managed', stops: '', geo: false, matched: 4, ips: 4, ownMatches: 0, ownPaths: [], ownTools: [] }] },
  edge: null, findings: [], alb: null, allowlist: { allow: [], deny: [], trustedProxies: [], drift: [], viewerIp: null, viewerAllowed: null }, tls: {}, vpc: null, blockPublicAccess: null,
} as unknown as NetworkResp;

describe('RequestMap', () => {
  it('shows each hop with its own figures and opens a node', async () => {
    const onOpen = vi.fn();
    renderWithProviders(<RequestMap d={net} coverageSince="2026-10-05T17:26:03.000Z" onOpen={onOpen} />);
    expect(screen.getByText('2,000 requests')).toBeInTheDocument();
    expect(screen.getByText('79% sent a token · WAF log since 17:26')).toBeInTheDocument();
    expect(screen.getByText(/\+104 if counting rules enforce · 4 yours/)).toBeInTheDocument();
    expect(screen.getByText(/No token 865 · invalid token 28/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^Gateway: 893 refused/ }));
    expect(onOpen).toHaveBeenCalledWith('gateway');
    await userEvent.click(screen.getByRole('radio', { name: 'Latency' }));
    expect(screen.getByText(/median$/)).toBeInTheDocument();
  });
  it('without a WAF (internal gateway): no WAF hop, the source is your network, and no edge figures', () => {
    const internal = { ...net, waf: null, path: { ...net.path, internet: null, waf: null, alb: { ...(net.path.alb ?? {}), scheme: 'internal', ingress: ['10.40.10.0/24'], listeners: [{ port: 443, protocol: 'HTTPS' }, { port: 8443, protocol: 'HTTPS' }], targets: [{ id: 'a', state: 'healthy' }], healthy: 1 } } } as unknown as NetworkResp;
    renderWithProviders(<RequestMap d={internal} coverageSince={null} onOpen={() => {}} />);
    expect(screen.queryByRole('button', { name: /^WAF:/ })).toBeNull();
    expect(screen.queryByText('All rules enforced')).toBeNull();
    expect(screen.getByRole('button', { name: /^Your network: — source IPs/ })).toBeInTheDocument();
    expect(screen.getByText('No WAF, so no edge log')).toBeInTheDocument();
    expect(screen.queryByText('blocked at the edge')).toBeNull();
  });
  it('a web ACL that could not be read keeps its WAF hop, marked unavailable, instead of "No WAF"', () => {
    const down = { ...net, waf: null, wafError: 'Rate exceeded', path: { ...net.path, internet: null, waf: null } } as NetworkResp;
    renderWithProviders(<RequestMap d={down} coverageSince={null} edgeLogged={false} onOpen={() => {}} />);
    expect(screen.queryByText('No WAF, so no edge log')).toBeNull();
    expect(screen.getByRole('button', { name: /^WAF:/ })).toBeInTheDocument();
    expect(screen.getByText("The WAF couldn't be read")).toBeInTheDocument();
    expect(screen.getByText("Couldn't read the web ACL")).toBeInTheDocument();
  });
  it('says there is no WAF log for a window before logging started, instead of zeros', () => {
    renderWithProviders(<RequestMap d={net} coverageSince="2026-10-05T17:26:03.000Z" edgeLogged={false} onOpen={() => {}} />);
    expect(screen.getByText('No WAF log for this window')).toBeInTheDocument();
    expect(screen.getByText('no WAF log')).toBeInTheDocument();
  });
});
