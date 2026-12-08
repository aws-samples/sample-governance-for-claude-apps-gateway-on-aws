// Unsent input survives a timed-out session: a panel with typed
// input keeps a copy under `console.pending.<key>` while it's open. When the session ends (idle or expired, not a
// deliberate sign-out), endSession moves every pending copy to `console.resume.<key>`; after signing in again the page
// (which the sign-in returns to) takes it back once and reopens the panel with what was typed, saying it wasn't sent.
// sessionStorage: this tab only, gone when the tab closes.
const PENDING = 'console.pending.', RESUME = 'console.resume.';

/** Keep a copy of a panel's unsent input while it's open. */
export function holdPending(key: string, value: unknown) {
  try { sessionStorage.setItem(PENDING + key, JSON.stringify({ at: Date.now(), value })); } catch { /* storage full or off: nothing to resume */ }
}
/** The panel closed, or what it held was sent: forget it. */
export function clearPending(key: string) { sessionStorage.removeItem(PENDING + key); }

/** Called by endSession: the session timed out, so the held input becomes resumable after sign-in. */
export function parkPending(timedOut: boolean) {
  const keys: string[] = [];
  for (let i = 0; i < sessionStorage.length; i++) { const k = sessionStorage.key(i); if (k?.startsWith(PENDING)) keys.push(k); }
  for (const k of keys) {
    const v = sessionStorage.getItem(k);
    sessionStorage.removeItem(k);
    if (timedOut && v) sessionStorage.setItem(RESUME + k.slice(PENDING.length), v);
  }
}

/** What a timed-out session left for `key` (at most 12 h old, the longest session). Doesn't remove it: safe in a
 *  useState initializer, which StrictMode runs twice. Call dropResume from an effect once it's been used. */
export function peekResume<T>(key: string, maxAgeMs = 12 * 3600e3): T | null {
  const raw = sessionStorage.getItem(RESUME + key);
  if (raw == null) return null;
  try {
    const { at, value } = JSON.parse(raw) as { at: number; value: T };
    return Date.now() - at <= maxAgeMs ? value : null;
  } catch { return null; }
}
export function dropResume(key: string) { sessionStorage.removeItem(RESUME + key); }

/** The line a resumed panel shows at the top: "Your session timed out. The cap wasn't sent. …". */
export const resumedLine = (what: string) => `Your session timed out. ${what} wasn't sent. Here's what you typed; check it and send it again.`;
