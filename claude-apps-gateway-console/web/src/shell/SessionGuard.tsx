// Watches the console session while signed in (deployed console only):
// - records real input (pointer, keys, wheel, touch) as activity; background page refreshes don't count;
// - renews the ID token shortly before it expires, so polling never hits a 401;
// - two minutes before the idle limit, asks "Still there?" with a countdown (WCAG 2.2.1: warn and allow extending);
// - at the limit, signs out to the sign-in page, which says the session timed out.
import { useEffect, useRef, useState } from 'react';
import { LogOut } from 'lucide-react';
import { endSession, ensureSession, idleRemaining, noteActivity, sessionPolicy, WARN_MS } from '@/lib/auth';

const ACTIVITY = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'mousemove'] as const;
const mmss = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

export function SessionGuard() {
  const [left, setLeft] = useState<number | null>(null);
  const warning = useRef(false);
  const stay = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    noteActivity();
    let last = 0;
    // While the warning is open only "Stay signed in" extends the session, so a passing mouse can't dismiss it.
    const onInput = () => { const n = Date.now(); if (!warning.current && n - last > 5000) { last = n; noteActivity(n); } };
    const tick = () => {
      const rem = idleRemaining();
      if (rem <= 0) { endSession('idle'); return; }
      const warn = rem <= WARN_MS;
      warning.current = warn;
      setLeft(warn ? rem : null);
      // Renews the token when it's about to expire; ends the session if Cognito refuses. A temporary failure is retried next tick.
      ensureSession().catch(() => {});
    };
    ACTIVITY.forEach((e) => window.addEventListener(e, onInput, { passive: true }));
    const onVisible = () => { if (document.visibilityState === 'visible') tick(); };
    document.addEventListener('visibilitychange', onVisible);
    const id = window.setInterval(tick, 1000);
    return () => { ACTIVITY.forEach((e) => window.removeEventListener(e, onInput)); document.removeEventListener('visibilitychange', onVisible); window.clearInterval(id); };
  }, []);

  useEffect(() => { if (left != null) stay.current?.focus(); }, [left != null]); // eslint-disable-line react-hooks/exhaustive-deps

  if (left == null) return null;
  const extend = () => { warning.current = false; noteActivity(); setLeft(null); ensureSession().catch(() => {}); };
  return (
    <div className="fixed inset-0 z-[60] grid place-items-center bg-black/40 p-4">
      <div role="alertdialog" aria-modal="true" aria-labelledby="session-warn-title" aria-describedby="session-warn-body"
        className="w-full max-w-sm rounded-card border border-line bg-panel p-5 shadow-pop"
        onKeyDown={(e) => { if (e.key === 'Escape') extend(); }}>
        <h2 id="session-warn-title" className="text-md font-semibold text-fg">Still there?</h2>
        <p id="session-warn-body" className="mt-1.5 text-sm text-fg-2">
          You'll be signed out in <span className="font-semibold tabular-nums text-fg">{mmss(left)}</span> after {sessionPolicy().idleMinutes} minutes without activity.
        </p>
        <div className="mt-4 flex items-center justify-end gap-2">
          <button type="button" onClick={() => endSession('signed-out')} className="inline-flex items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 py-1.5 text-sm text-fg hover:bg-panel-2"><LogOut size={14} aria-hidden />Sign out</button>
          <button ref={stay} type="button" onClick={extend} className="rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg hover:opacity-95">Stay signed in</button>
        </div>
      </div>
    </div>
  );
}
