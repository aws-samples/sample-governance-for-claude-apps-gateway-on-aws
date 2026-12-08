// Cognito Hosted UI sign-in (authorization code + PKCE, public client).
// Deployed: /console-config.json is written by the CDK stack; the SPA signs in and sends the ID
// token (aud = console client id, carries cognito:groups) to the API's JWT authorizer.
// Local dev: the file is absent, auth is skipped, and the local API (127.0.0.1 only) needs none.
//
// Session (both limits set at setup, see .env CONSOLE_SESSION_*; Cognito enforces the maximum):
// - Idle timeout: no keyboard, pointer or wheel input for `idleMinutes` ends the session. Background refreshes of the
//   page don't count as activity. Two minutes before, a dialog offers "Stay signed in" (WCAG 2.2.1).
// - Maximum session: the refresh token lasts `maxHours`; after that a new sign-in is required however active you are.
// - While active, the short-lived ID token is renewed silently with the refresh token.
// Either way the session ends with a real sign-out (refresh token revoked, Cognito session cleared) and the sign-in
// page says it timed out; the page you were on is never replaced with "unavailable" errors. Signing in again returns
// you to that page.
// - A renewal that fails for a temporary reason (no network, Cognito 5xx or 429) is retried and never ends the session:
//   requests fail with "couldn't reach the sign-in service" and the next one tries again. Only Cognito refusing the
//   refresh token (4xx) ends it.
// - Signing out signs out every tab of the Admin Center in this browser (each tab holds its own tokens).

import type { Me } from './access';
import { parkPending } from './resume';
export interface SessionPolicy { idleMinutes: number; maxHours: number }
export const DEFAULT_SESSION: SessionPolicy = { idleMinutes: 60, maxHours: 12 };
export interface ConsoleConfig {
  auth: { domain: string; clientId: string; redirectUri: string; logoutUri: string }; adminGroup: string; gatewayName: string;
  /** For the public /connect page (added with the setup page; absent in older deployments). */
  gateway?: { publicUrl: string; bootstrapUrl: string };
  /** Console session limits (absent in older deployments: the defaults apply). */
  session?: SessionPolicy;
}
const TOKEN = 'console.idToken', EXP = 'console.idTokenExp', REFRESH = 'console.refreshToken', VERIFIER = 'console.pkce', STATE = 'console.state';
const RETURN = 'console.return', ACTIVE = 'console.lastActive', ENDED = 'console.signedOut';
/** Why the last session ended, shown once on the sign-in page. */
export type EndReason = 'idle' | 'expired' | 'signed-out';
/** Time before the idle limit when the "still there?" dialog appears. */
export const WARN_MS = 2 * 60e3;
/** Waits between renewal attempts after a temporary failure (three attempts in all). */
export const REFRESH_RETRY_MS = [1000, 3000];
/** After the attempts all fail, how long requests fail fast before the next renewal is tried. */
export const REFRESH_COOLDOWN_MS = 15_000;
/** The session is fine but its token couldn't be renewed just now (network, Cognito 5xx or 429). Retry later. */
export class SessionUnavailable extends Error {
  constructor() { super("Couldn't reach the sign-in service to renew your session. Check your connection; the next request tries again."); this.name = 'SessionUnavailable'; }
}

const b64url = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rand = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));

export async function loadConsoleConfig(): Promise<ConsoleConfig | null> {
  try {
    const r = await fetch('/console-config.json', { cache: 'no-store' });
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) return null;
    return (await r.json()) as ConsoleConfig;
  } catch { return null; }
}

export function claims(): Record<string, unknown> | null {
  const t = sessionStorage.getItem(TOKEN);
  if (!t) return null;
  try { return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { return null; }
}

/* ---------- session state ---------- */
/** The deployed config, once initAuth has run (null in local dev: no session to manage). */
let current: ConsoleConfig | null = null;
let ending = false;
type Renewal = 'ok' | 'ended' | 'unavailable';
let refreshing: Promise<Renewal> | null = null;
let unavailableUntil = 0;
export const sessionPolicy = (): SessionPolicy => ({ ...DEFAULT_SESSION, ...(current?.session ?? {}) });
const tokenExp = () => Number(sessionStorage.getItem(EXP) ?? 0) * 1000;
const tokenValid = (now = Date.now()) => !!sessionStorage.getItem(TOKEN) && tokenExp() - 60e3 > now;
const lastActive = () => Number(sessionStorage.getItem(ACTIVE) ?? 0);
export function noteActivity(now = Date.now()) { if (!ending) sessionStorage.setItem(ACTIVE, String(now)); }
/** Milliseconds until the idle limit (negative once it has passed). */
export const idleRemaining = (now = Date.now()) => lastActive() + sessionPolicy().idleMinutes * 60e3 - now;
/** True on the deployed console (signed in through Cognito); false in local dev. */
export const isDeployed = () => current != null;

function store(idToken: string, expiresIn: number) {
  sessionStorage.setItem(TOKEN, idToken);
  sessionStorage.setItem(EXP, String(Math.floor(Date.now() / 1000) + expiresIn));
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/**
 * Renew the ID token with the refresh token. One renewal at a time. 'ended': Cognito refused the refresh token (4xx:
 * revoked, or the maximum session reached). 'unavailable': no answer, a 5xx or a 429 on every attempt; the session
 * isn't over.
 */
function refresh(cfg: ConsoleConfig): Promise<Renewal> {
  const rt = sessionStorage.getItem(REFRESH);
  if (!rt) return Promise.resolve('ended');
  if (!refreshing && Date.now() < unavailableUntil) return Promise.resolve('unavailable');
  refreshing ??= (async () => {
    try {
      for (let attempt = 0; ; attempt++) {
        let temporary: boolean;
        try {
          const r = await fetch(cfg.auth.domain + '/oauth2/token', {
            method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'refresh_token', client_id: cfg.auth.clientId, refresh_token: rt }),
          });
          if (r.ok) {
            const t = (await r.json()) as { id_token: string; expires_in: number };
            store(t.id_token, t.expires_in);
            return 'ok';
          }
          temporary = r.status >= 500 || r.status === 429;
          if (!temporary) return 'ended';
        } catch { temporary = true; } // no network, DNS, CORS failure: no answer from Cognito
        // Signed out in another tab while this one waited: don't renew a session that has ended.
        if (ending || sessionStorage.getItem(REFRESH) !== rt) return 'ended';
        if (attempt >= REFRESH_RETRY_MS.length) { unavailableUntil = Date.now() + REFRESH_COOLDOWN_MS; return 'unavailable'; }
        await sleep(REFRESH_RETRY_MS[attempt]);
      }
    } finally { refreshing = null; }
  })();
  return refreshing;
}

/**
 * Sign out for real: revoke the refresh token, clear this tab's tokens, end the Cognito session (/logout), and land on
 * the sign-in page, which says why. The current page is remembered so signing in again returns to it.
 */
export function endSession(reason: EndReason, cfg: ConsoleConfig | null = current) {
  if (!cfg || ending) return;
  ending = true;
  // A deliberate sign-out ends every tab; a timeout ends only this one (another tab may be in use).
  if (reason === 'signed-out') announceSignOut();
  const rt = sessionStorage.getItem(REFRESH);
  if (rt) {
    // Fire and forget; keepalive lets it finish while the page navigates away.
    try {
      void Promise.resolve(fetch(cfg.auth.domain + '/oauth2/revoke', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: rt, client_id: cfg.auth.clientId }) })).catch(() => {});
    } catch { /* revocation is best effort; the token still expires */ }
  }
  for (const k of [TOKEN, EXP, REFRESH, ACTIVE]) sessionStorage.removeItem(k);
  // Unsent input in an open panel comes back after sign-in when the session timed out (lib/resume.ts).
  parkPending(reason !== 'signed-out');
  sessionStorage.setItem(ENDED, reason);
  if (reason !== 'signed-out') sessionStorage.setItem(RETURN, location.pathname + location.search + location.hash);
  else sessionStorage.removeItem(RETURN);
  const u = new URL(cfg.auth.domain + '/logout');
  u.search = new URLSearchParams({ client_id: cfg.auth.clientId, logout_uri: cfg.auth.logoutUri }).toString();
  location.assign(u.toString());
}
export const signOut = (cfg: ConsoleConfig) => endSession('signed-out', cfg);

/** Why the previous session ended (read once: the sign-in page shows it, a reload doesn't). */
export function takeEndReason(): EndReason | null {
  const r = sessionStorage.getItem(ENDED) as EndReason | null;
  sessionStorage.removeItem(ENDED);
  return r === 'idle' || r === 'expired' || r === 'signed-out' ? r : null;
}

/* ---------- every tab ---------- */
const CHANNEL = 'console.auth';
let channel: BroadcastChannel | null = null;
/** Another tab signed out: end this tab's session too (its own refresh token is revoked as well). */
function signedOutElsewhere() {
  if (!current || ending) return;
  if (!sessionStorage.getItem(REFRESH) && !sessionStorage.getItem(TOKEN)) return; // already on the sign-in page
  endSession('signed-out', current);
}
/** Listen for a sign-out in another tab of this origin. BroadcastChannel where there is one, else the storage event. */
function listenForSignOut() {
  if (typeof BroadcastChannel !== 'undefined') {
    channel ??= new BroadcastChannel(CHANNEL);
    channel.onmessage = (m: MessageEvent) => { if ((m.data as { type?: string } | null)?.type === 'signed-out') signedOutElsewhere(); };
  } else {
    window.addEventListener('storage', (e) => { if (e.key === CHANNEL && e.newValue) signedOutElsewhere(); });
  }
}
function announceSignOut() {
  try {
    if (channel) channel.postMessage({ type: 'signed-out' });
    else if (typeof BroadcastChannel === 'undefined') localStorage.setItem(CHANNEL, String(Date.now()));
  } catch { /* best effort: the other tabs' tokens still expire */ }
}

/**
 * Called before every API request. Returns false when the session is over; the caller then waits instead of failing,
 * because the page is already navigating to sign-in (so it never flashes "unavailable"). Throws SessionUnavailable
 * when the token couldn't be renewed for a temporary reason and has expired (the request fails; the session stays).
 */
export async function ensureSession(now = Date.now()): Promise<boolean> {
  const cfg = current;
  if (!cfg) return true;
  if (ending) return false;
  if (idleRemaining(now) <= 0) { endSession('idle', cfg); return false; }
  if (tokenValid(now)) return true;
  const r = await refresh(cfg);
  if (r === 'ok') return true;
  if (r === 'unavailable') {
    if (tokenExp() > Date.now()) return true; // still valid for a few seconds: use it
    throw new SessionUnavailable();
  }
  endSession('expired', cfg);
  return false;
}

/** The API answered 401 (the token was rejected): try one renewal; if Cognito refuses it, the session is over. */
export async function onUnauthorized(): Promise<boolean> {
  const cfg = current;
  if (!cfg || ending) return false;
  const r = await refresh(cfg);
  if (r === 'ok') return true;
  if (r === 'unavailable') throw new SessionUnavailable();
  endSession('expired', cfg);
  return false;
}

/** A promise that never settles: queries and writes stay pending while the page leaves for sign-in. */
export const parked = <T,>(): Promise<T> => new Promise<T>(() => {});

/* ---------- sign-in ---------- */
export async function signIn(cfg: ConsoleConfig) {
  const verifier = rand(48), state = rand(16);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  sessionStorage.setItem(VERIFIER, verifier); sessionStorage.setItem(STATE, state);
  // After a timeout, come back to the page that was open; otherwise to where sign-in was started.
  if (!sessionStorage.getItem(RETURN)) sessionStorage.setItem(RETURN, location.pathname + location.search);
  const u = new URL(cfg.auth.domain + '/oauth2/authorize');
  u.search = new URLSearchParams({ response_type: 'code', client_id: cfg.auth.clientId, redirect_uri: cfg.auth.redirectUri, scope: 'openid email profile', state, code_challenge: challenge, code_challenge_method: 'S256' }).toString();
  location.assign(u.toString());
}

async function completeCallback(cfg: ConsoleConfig) {
  const p = new URLSearchParams(location.search);
  const code = p.get('code'), state = p.get('state');
  if (p.get('error')) throw new Error(`${p.get('error')}: ${p.get('error_description') ?? ''}`);
  if (!code || state !== sessionStorage.getItem(STATE)) throw new Error('Sign-in state mismatch; please retry.');
  const r = await fetch(cfg.auth.domain + '/oauth2/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: cfg.auth.clientId, code, redirect_uri: cfg.auth.redirectUri, code_verifier: sessionStorage.getItem(VERIFIER) ?? '' }),
  });
  if (!r.ok) throw new Error(`Token exchange failed (${r.status})`);
  const t = (await r.json()) as { id_token: string; expires_in: number; refresh_token?: string };
  store(t.id_token, t.expires_in);
  if (t.refresh_token) sessionStorage.setItem(REFRESH, t.refresh_token);
  noteActivity();
  for (const k of [VERIFIER, STATE, ENDED]) sessionStorage.removeItem(k);
  const back = sessionStorage.getItem(RETURN) ?? '/'; sessionStorage.removeItem(RETURN);
  history.replaceState(null, '', back);
}

/** `me` is the caller's console role from GET /me, filled in by main.tsx before the shell renders. */
export type AuthState = { mode: 'local'; me?: Me }
  | { mode: 'signed-out'; cfg: ConsoleConfig; reason: EndReason | null }
  | { mode: 'signed-in'; cfg: ConsoleConfig; email: string; me?: Me }
  | { mode: 'error'; message: string; cfg?: ConsoleConfig; /** Temporary (the sign-in service didn't answer): reload, don't sign in again. */ temporary?: boolean };

/** Resolve auth before rendering. Without a live session it resolves 'signed-out' so the splash can offer sign-in. */
export async function initAuth(): Promise<AuthState> {
  const cfg = await loadConsoleConfig();
  if (!cfg) return { mode: 'local' };
  current = cfg;
  listenForSignOut();
  try {
    if (location.pathname === '/callback') await completeCallback(cfg);
    const had = !!sessionStorage.getItem(TOKEN);
    if (had && !lastActive()) noteActivity(); // a session from before idle tracking: count from now
    // A reload or a returning tab: idle too long, or a stale token that Cognito won't renew, is a timeout. End it properly
    // (Cognito session too, or "Sign in" would let anyone at this browser straight back in); the page navigates away.
    if (had && idleRemaining() <= 0) { endSession('idle', cfg); return parked(); }
    if (had && !tokenValid()) {
      const r = await refresh(cfg);
      if (r === 'ended') { endSession('expired', cfg); return parked(); }
      if (r === 'unavailable' && tokenExp() <= Date.now()) return { mode: 'error', message: new SessionUnavailable().message, cfg, temporary: true };
    }
    if (!tokenValid() && !(had && tokenExp() > Date.now())) return { mode: 'signed-out', cfg, reason: takeEndReason() };
    const c = claims() ?? {};
    // The role comes from the API (live Cognito membership), not the token's groups, which can be up to an hour old.
    return { mode: 'signed-in', cfg, email: String(c.email ?? c['cognito:username'] ?? '') };
  } catch (e) {
    return { mode: 'error', message: (e as Error).message, cfg };
  }
}
/** For tests: reset module state. */
export function __resetAuthForTests(cfg: ConsoleConfig | null = null, { listen = false } = {}) {
  current = cfg; ending = false; refreshing = null; unavailableUntil = 0;
  channel?.close(); channel = null;
  if (cfg && listen) listenForSignOut();
}
