// Console session: idle and maximum timeouts sign out for real and land on sign-in with a "timed out" notice; the
// token renews silently while active; a rejected token never surfaces as an in-page error.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react';
import { __resetAuthForTests, endSession, ensureSession, initAuth, noteActivity, REFRESH_COOLDOWN_MS, SessionUnavailable, takeEndReason, type ConsoleConfig } from '@/lib/auth';
import { holdPending, peekResume } from '@/lib/resume';
import { authedFetch } from '@/lib/api';
import { SignInSplash } from '@/pages/public/SignInSplash';
import { SessionGuard } from '@/shell/SessionGuard';

const cfg: ConsoleConfig = {
  auth: { domain: 'https://auth.example.com', clientId: 'cid', redirectUri: 'https://console.example.com/callback', logoutUri: 'https://console.example.com/' },
  adminGroup: 'console-admins', gatewayName: 'gw', session: { idleMinutes: 30, maxHours: 8 },
};
const NOW = Date.parse('2026-10-06T12:00:00Z');
let assigned: string[] = [];
let realLocation: Location;
const fetchMock = vi.fn();

function signedIn({ expIn = 3600, activeAgo = 0 } = {}) {
  sessionStorage.setItem('console.idToken', 'h.' + btoa(JSON.stringify({ email: 'a@example.com' })) + '.s');
  sessionStorage.setItem('console.idTokenExp', String(Math.floor(NOW / 1000) + expIn));
  sessionStorage.setItem('console.refreshToken', 'rt');
  sessionStorage.setItem('console.lastActive', String(NOW - activeAgo));
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  sessionStorage.clear(); assigned = []; fetchMock.mockReset();
  fetchMock.mockImplementation(async (u: string) => (String(u).endsWith('/oauth2/token') ? json(200, { id_token: 'renewed.t.x', expires_in: 3600 }) : json(200, {})));
  vi.stubGlobal('fetch', fetchMock);
  realLocation = window.location;
  Object.defineProperty(window, 'location', { configurable: true, value: { ...realLocation, pathname: '/access/people', search: '?range=7d', hash: '', origin: 'https://console.example.com', assign: (u: string) => assigned.push(u), reload: vi.fn() } });
  __resetAuthForTests(cfg);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); Object.defineProperty(window, 'location', { configurable: true, value: realLocation }); __resetAuthForTests(null); });

describe('session end', () => {
  it('idle past the limit: revokes the refresh token, ends the Cognito session, remembers the page, says why once', async () => {
    signedIn({ activeAgo: 31 * 60e3 });
    expect(await ensureSession()).toBe(false);
    expect(fetchMock).toHaveBeenCalledWith('https://auth.example.com/oauth2/revoke', expect.objectContaining({ method: 'POST', keepalive: true }));
    expect(assigned[0]).toMatch(/^https:\/\/auth\.example\.com\/logout\?client_id=cid&logout_uri=/);
    expect(sessionStorage.getItem('console.idToken')).toBeNull();
    expect(sessionStorage.getItem('console.refreshToken')).toBeNull();
    expect(sessionStorage.getItem('console.return')).toBe('/access/people?range=7d');
    expect(takeEndReason()).toBe('idle');
    expect(takeEndReason()).toBeNull(); // shown once
  });

  it('timed out with a panel open: its unsent input is kept for after sign-in; a deliberate sign-out drops it (14)', async () => {
    signedIn({ activeAgo: 31 * 60e3 });
    holdPending('setcap', { text: '25' });
    expect(await ensureSession()).toBe(false);
    expect(sessionStorage.getItem('console.pending.setcap')).toBeNull();
    expect(peekResume<{ text: string }>('setcap')).toEqual({ text: '25' });
    sessionStorage.clear(); __resetAuthForTests(cfg); signedIn();
    holdPending('setcap', { text: '30' });
    endSession('signed-out');
    expect(peekResume('setcap')).toBeNull();
    expect(sessionStorage.getItem('console.pending.setcap')).toBeNull();
  });

  it('active with an expiring token: renews silently with the refresh token', async () => {
    signedIn({ expIn: 30 });
    fetchMock.mockResolvedValueOnce(json(200, { id_token: 'new.token.x', expires_in: 1800 }));
    expect(await ensureSession()).toBe(true);
    expect(String(fetchMock.mock.calls[0][1].body)).toContain('grant_type=refresh_token');
    expect(sessionStorage.getItem('console.idToken')).toBe('new.token.x');
    expect(assigned).toEqual([]);
  });

  it('refresh refused (maximum session reached): signs out as expired', async () => {
    signedIn({ expIn: 30 });
    fetchMock.mockResolvedValueOnce(json(400, { error: 'invalid_grant' })).mockResolvedValue(json(200, {}));
    expect(await ensureSession()).toBe(false);
    expect(assigned[0]).toMatch(/\/logout\?/);
    expect(takeEndReason()).toBe('expired');
  });

  it('a 401 from the API renews once and retries; if renewal fails the request waits (no error) while signing out', async () => {
    signedIn();
    fetchMock.mockResolvedValueOnce(json(401, { message: 'Unauthorized' })).mockResolvedValueOnce(json(200, { id_token: 't2', expires_in: 1800 })).mockResolvedValueOnce(json(200, { ok: true }));
    const r = await authedFetch('/api/x');
    expect(r.status).toBe(200);
    expect(fetchMock.mock.calls[2][1].headers.get('authorization')).toBe('Bearer t2');

    __resetAuthForTests(cfg); signedIn(); fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(json(401, {})).mockResolvedValueOnce(json(400, { error: 'invalid_grant' })).mockResolvedValue(json(200, {}));
    let settled = false;
    void authedFetch('/api/x').then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);
    expect(assigned[0]).toMatch(/\/logout\?/);
  });

  it('a reload after the idle limit signs out (Cognito too) instead of rendering the console', async () => {
    signedIn({ activeAgo: 45 * 60e3 });
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (String(u).endsWith('/console-config.json') ? json(200, cfg) : json(200, {}))));
    let resolved = false;
    void initAuth().then(() => { resolved = true; });
    await vi.advanceTimersByTimeAsync(10);
    expect(resolved).toBe(false);
    expect(assigned[0]).toMatch(/\/logout\?/);
    expect(takeEndReason()).toBe('idle');
  });
});

describe('renewal that fails for a temporary reason', () => {
  const tokenCalls = () => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith('/oauth2/token')).length;
  it('retries after a 5xx or no network, and renews without signing out', async () => {
    signedIn({ expIn: 30 });
    fetchMock.mockResolvedValueOnce(json(503, {})).mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce(json(200, { id_token: 'third.try.x', expires_in: 1800 }));
    const p = ensureSession();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await p).toBe(true);
    expect(tokenCalls()).toBe(3);
    expect(sessionStorage.getItem('console.idToken')).toBe('third.try.x');
    expect(assigned).toEqual([]);
  });
  it('every attempt failing never ends the session: an expired token fails the request, retried after a cool-down', async () => {
    signedIn({ expIn: -5 });
    fetchMock.mockImplementation(async (u: string) => (String(u).endsWith('/oauth2/token') ? json(429, {}) : json(200, {})));
    const p = ensureSession().catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await p).toBeInstanceOf(SessionUnavailable);
    expect(tokenCalls()).toBe(3);
    expect(assigned).toEqual([]);
    expect(sessionStorage.getItem('console.refreshToken')).toBe('rt');
    // During the cool-down a request fails at once, without asking Cognito again.
    await expect(ensureSession()).rejects.toBeInstanceOf(SessionUnavailable);
    expect(tokenCalls()).toBe(3);
    // After it, Cognito answers again: renewed.
    await vi.advanceTimersByTimeAsync(REFRESH_COOLDOWN_MS);
    fetchMock.mockImplementation(async (u: string) => (String(u).endsWith('/oauth2/token') ? json(200, { id_token: 'back.t.x', expires_in: 1800 }) : json(200, {})));
    expect(await ensureSession()).toBe(true);
    expect(sessionStorage.getItem('console.idToken')).toBe('back.t.x');
  });
  it('a token still valid for a few seconds is used while the renewal is unavailable', async () => {
    signedIn({ expIn: 30 });
    fetchMock.mockImplementation(async (u: string) => (String(u).endsWith('/oauth2/token') ? json(502, {}) : json(200, {})));
    const p = ensureSession();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await p).toBe(true);
    expect(assigned).toEqual([]);
  });
  it('a 401 from the API while Cognito is unreachable fails that request instead of signing out', async () => {
    signedIn();
    fetchMock.mockImplementation(async (u: string) => (String(u).endsWith('/oauth2/token') ? Promise.reject(new TypeError('Failed to fetch')) : json(401, {})));
    const p = authedFetch('/api/x').catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await p).toBeInstanceOf(SessionUnavailable);
    expect(assigned).toEqual([]);
  });
  it('a reload while Cognito is unreachable with an expired token: a "try again" page, not a sign-out', async () => {
    signedIn({ expIn: -5 });
    vi.stubGlobal('fetch', vi.fn(async (u: string) => (String(u).endsWith('/console-config.json') ? json(200, cfg) : json(503, {}))));
    const p = initAuth();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await p).toMatchObject({ mode: 'error', temporary: true, message: expect.stringMatching(/Couldn't reach the sign-in service/) });
    expect(assigned).toEqual([]);
  });
});
describe('sign-out in every tab', () => {
  /** BroadcastChannel delivers on the event loop, not on (fake) timers. */
  const tick = (globalThis as unknown as { setImmediate: (f: () => void) => void }).setImmediate; // not faked
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((r) => tick(r)); };
  it('signing out tells the other tabs', async () => {
    signedIn(); __resetAuthForTests(cfg, { listen: true });
    const other = new BroadcastChannel('console.auth');
    const got: unknown[] = [];
    other.onmessage = (m) => { got.push(m.data); };
    try {
      endSession('signed-out');
      await settle();
      expect(got).toEqual([{ type: 'signed-out' }]);
      // A timeout ends only this tab.
      __resetAuthForTests(cfg, { listen: true }); signedIn(); got.length = 0;
      endSession('idle');
      await settle();
      expect(got).toEqual([]);
    } finally { other.close(); }
  });
  it('a sign-out in another tab signs this one out: its refresh token revoked, the Cognito session ended', async () => {
    signedIn(); __resetAuthForTests(cfg, { listen: true });
    const other = new BroadcastChannel('console.auth');
    try {
      other.postMessage({ type: 'signed-out' });
      await settle();
      expect(fetchMock).toHaveBeenCalledWith('https://auth.example.com/oauth2/revoke', expect.objectContaining({ method: 'POST' }));
      expect(assigned[0]).toMatch(/\/logout\?/);
      expect(sessionStorage.getItem('console.refreshToken')).toBeNull();
      expect(takeEndReason()).toBe('signed-out');
    } finally { other.close(); }
  });
});
describe('sign-in page notice', () => {
  it('idle: "Session timed out" with the idle limit; manual sign-out: a plain line', () => {
    const { rerender } = render(<SignInSplash onSignIn={() => {}} reason="idle" policy={{ idleMinutes: 30, maxHours: 8 }} />);
    expect(screen.getByRole('status')).toHaveTextContent('Session timed out');
    expect(screen.getByRole('status')).toHaveTextContent('after 30 minutes without activity');
    rerender(<SignInSplash onSignIn={() => {}} reason="expired" policy={{ idleMinutes: 30, maxHours: 8 }} />);
    expect(screen.getByRole('status')).toHaveTextContent('last up to 8 hours');
    rerender(<SignInSplash onSignIn={() => {}} reason="signed-out" policy={{ idleMinutes: 30, maxHours: 8 }} />);
    expect(screen.getByRole('status')).toHaveTextContent("You're signed out.");
    rerender(<SignInSplash onSignIn={() => {}} />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('SessionGuard', () => {
  it('warns 2 minutes before the idle limit; Stay signed in extends; ignoring it signs out', async () => {
    signedIn();
    render(<SessionGuard />);
    // Passive time: no input for 28 minutes → warning (30 min limit).
    await act(async () => { await vi.advanceTimersByTimeAsync(28 * 60e3 + 1000); });
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Still there?');
    // Moving the mouse doesn't dismiss it; the button does.
    fireEvent.mouseMove(window);
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stay signed in' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // Ignored this time: signed out at the limit.
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60e3 + 2000); });
    expect(assigned[0]).toMatch(/\/logout\?/);
    expect(takeEndReason()).toBe('idle');
  });
  it('real input keeps the session alive', async () => {
    signedIn();
    render(<SessionGuard />);
    for (let i = 0; i < 4; i++) { await act(async () => { await vi.advanceTimersByTimeAsync(20 * 60e3); }); fireEvent.keyDown(window, { key: 'a' }); noteActivity(Date.now()); }
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(assigned).toEqual([]);
  });
});
