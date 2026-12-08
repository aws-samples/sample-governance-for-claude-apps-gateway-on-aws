// Shared feedback primitives: the console's own confirm dialog (no window.confirm),
// notifications, and the layer stack that decides which open panel or dialog an Escape belongs to.
//
// - Layers: every open Sheet / dialog registers itself; Escape goes to the top-most one only, and a layer that is
//   busy ignores it. Focus moves into a layer when it opens, Tab stays inside, and focus returns to whatever had it.
// - Confirm: `confirmAction({ title, body, confirmLabel, run })` opens the dialog; while `run` is pending the dialog
//   is busy (Cancel / Esc / scrim do nothing) and its error is shown inside the dialog, word for word, with the
//   confirm button turning into Retry. Resolves true once `run` succeeded, false when cancelled.
// - Notifications: `notify({ tone, title, detail, action })`. Success fades after 6 s; failures and progress stay
//   until dismissed or updated. At most three; announced politely. Bottom right, top on phones.
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import { X } from 'lucide-react';
const cn = (...xs: Array<string | false | null | undefined>) => xs.filter(Boolean).join(' ');

/* ───────────── tiny external store ───────────── */
function store<T>(initial: T) {
  let v = initial; const subs = new Set<() => void>();
  return {
    get: () => v,
    set: (n: T | ((p: T) => T)) => { v = typeof n === 'function' ? (n as (p: T) => T)(v) : n; subs.forEach((f) => f()); },
    sub: (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; },
  };
}

/* ───────────── layer stack ───────────── */
interface Layer { id: string; onEscape: () => void; busy: () => boolean }
const layers: Layer[] = [];
let listening = false;
function onKey(e: KeyboardEvent) {
  if (e.key !== 'Escape' || !layers.length) return;
  const top = layers[layers.length - 1];
  e.stopPropagation();
  if (!top.busy()) top.onEscape();
}
/** Register an open layer. Escape reaches only the top-most one; while `busy` it is ignored. */
export function useLayer(open: boolean, onEscape: () => void, busy = false): string {
  const id = useId();
  const esc = useRef(onEscape); esc.current = onEscape;
  const b = useRef(busy); b.current = busy;
  useEffect(() => {
    if (!open) return;
    if (!listening) { window.addEventListener('keydown', onKey); listening = true; }
    layers.push({ id, onEscape: () => esc.current(), busy: () => b.current });
    return () => { const i = layers.findIndex((l) => l.id === id); if (i >= 0) layers.splice(i, 1); };
  }, [open, id]);
  return id;
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
/** Move focus into `ref` when it opens (to `initial` if given), keep Tab inside, give focus back on close. */
export function useFocusTrap(open: boolean, ref: RefObject<HTMLElement>, initial?: RefObject<HTMLElement>) {
  useEffect(() => {
    if (!open) return;
    const back = document.activeElement as HTMLElement | null;
    const t = setTimeout(() => {
      const el = ref.current; if (!el) return;
      const visible = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].find((x) => x.getClientRects().length > 0);
      (initial?.current ?? el.querySelector<HTMLElement>('[data-autofocus]') ?? visible ?? el).focus();
    }, 0);
    const trap = (e: KeyboardEvent) => {
      const el = ref.current; if (e.key !== 'Tab' || !el || !el.contains(document.activeElement)) return;
      const f = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.getClientRects().length > 0 || x === document.activeElement);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', trap);
    return () => { clearTimeout(t); document.removeEventListener('keydown', trap); if (back && document.contains(back)) back.focus(); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
}

/* ───────────── confirm dialog ───────────── */
export interface ConfirmOpts {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  /** Red confirm button: only when requests will be refused or data is deleted. */
  danger?: boolean;
  /** The write. While pending the dialog is locked; a rejection is shown in the dialog and offers Retry. */
  run?: () => Promise<unknown>;
  busyLabel?: string;
}
interface ConfirmState extends ConfirmOpts { key: number; resolve: (ok: boolean) => void }
const confirmStore = store<ConfirmState | null>(null);
let confirmKey = 0;
/** Open the console's confirm dialog. Resolves true after `run` succeeded (or on confirm when there's no `run`). */
export function confirmAction(o: ConfirmOpts): Promise<boolean> {
  return new Promise((resolve) => {
    confirmStore.get()?.resolve(false);
    confirmStore.set({ ...o, key: ++confirmKey, resolve });
  });
}
/** "Discard this cap?" before closing a panel with unsent input. `what` says what was entered. */
export const confirmDiscard = (what: string, title = 'Discard what you entered?', keepLabel = 'Keep editing') =>
  confirmAction({ title, body: <p>{what} Nothing has been sent.</p>, confirmLabel: 'Discard', cancelLabel: keepLabel });
/** The API's audit-log query ran past its deadline (core/logs.ts InsightsTimeout): a slow range, not an outage. */
export const timedOut = (e: unknown) => !!e && typeof e === 'object' && ((e as { body?: { error?: string } }).body?.error === 'InsightsTimeout' || stillRunning(e));
/** The API answered 202: a long audit-log query (30 days) is still running in CloudWatch and the same request, asked
 *  again, picks it up (api core/logs.ts InsightsPending). Not an error unless it never finishes. */
export const stillRunning = (e: unknown) => !!e && typeof e === 'object' && (e as { status?: number; body?: { pending?: boolean } }).status === 202 && !!(e as { body?: { pending?: boolean } }).body?.pending;
/** Asks while a query is still running before the page says so (each ask waits up to ~20 s on the API). */
export const STILL_RUNNING_ASKS = 20;
/** Reads retry once, but not a timed-out query: the same range takes as long again (a 30-day page waited ~52 s
 *  to say "timed out" at 5,000 people in the scale test). A query still running is asked again until it's done. */
export const retryRead = (failures: number, e: unknown) => (stillRunning(e) ? failures < STILL_RUNNING_ASKS : failures < 1 && !timedOut(e));
/** Still running: ask again when the API says (3 s); otherwise React Query's usual back-off. */
export const retryDelay = (failures: number, e: unknown) => (stillRunning(e) ? Number((e as { body?: { retryAfterMs?: number } }).body?.retryAfterMs) || 3000 : Math.min(1000 * 2 ** failures, 30_000));
/** A telemetry query came back cut at CloudWatch's series maximum (500 per query): some people aren't in this view. */
export function CappedNote({ capped }: { capped?: { queries: number; seriesLimit: number } | null }) {
  if (!capped) return null;
  return (
    <div role="note" className="mb-3 rounded-ctl border border-line border-l-[3px] border-l-warn bg-panel px-3 py-2 text-sm text-fg-2">
      CloudWatch returns at most {capped.seriesLimit.toLocaleString('en-US')} series per telemetry query. This view asks in parts so that everyone is counted, but {capped.queries === 1 ? 'one query' : `${capped.queries.toLocaleString('en-US')} queries`} still reached that in a part that can&apos;t be split further (people whose sub isn&apos;t a Cognito id, or a fleet past about 200,000 people), so some people&apos;s telemetry (tokens, estimated USD, apps) may be missing here. The gateway&apos;s spend meter on Spend limits counts everyone.
    </div>
  );
}
/** While a long audit-log query runs (a query's `failureReason` between asks): what the page is waiting for. */
export function StillReading({ reason }: { reason: unknown }) {
  if (!stillRunning(reason)) return null;
  return <div role="status" className="rounded-ctl border border-line border-l-[3px] border-l-accent bg-panel px-3 py-2 text-sm text-fg-2">{errorText(reason)}</div>;
}
export function errorText(e: unknown): string {
  if (e && typeof e === 'object') {
    const body = (e as { body?: { message?: string; error?: string; detail?: unknown } }).body;
    if (body?.message) return body.message;
    if (typeof body?.detail === 'string' && body.detail) return body.detail;
    if (body?.error) return body.error;
  }
  return e instanceof Error ? e.message : String(e);
}

export function ConfirmDialog({ open, title, body, confirmLabel, cancelLabel = 'Cancel', danger, busy, busyLabel, error, onConfirm, onCancel }: {
  open: boolean; title: string; body: ReactNode; confirmLabel: string; cancelLabel?: string; danger?: boolean; busy?: boolean; busyLabel?: string; error?: string | null; onConfirm: () => void; onCancel: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId(), bodyId = useId();
  useLayer(open, onCancel, !!busy);
  useFocusTrap(open, box, cancel);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[70] flex items-end justify-center p-3 md:items-center">
      <div className="absolute inset-0 bg-black/50" aria-hidden onClick={() => { if (!busy) onCancel(); }} />
      <div ref={box} role="alertdialog" aria-modal aria-labelledby={titleId} aria-describedby={bodyId} aria-busy={busy || undefined}
        className="relative w-full max-w-[460px] rounded-xl border border-line bg-panel p-5 shadow-pop">
        <h2 id={titleId} className="text-base font-semibold text-fg">{title}</h2>
        <div id={bodyId} className="mt-2 space-y-2 text-sm text-fg-2">{body}</div>
        {error && <p role="alert" className="mt-3 rounded-ctl border border-line border-l-[3px] border-l-bad px-3 py-2 text-xs text-fg-2"><span className="font-semibold text-fg">Didn&apos;t work.</span> <span className="font-mono">{error}</span> Nothing changed.</p>}
        <div className="mt-4 flex flex-col-reverse gap-2 md:flex-row md:justify-end">
          <button ref={cancel} type="button" disabled={busy} onClick={onCancel} className="h-9 rounded-ctl border border-line bg-panel px-3 text-sm text-fg hover:bg-panel-2 disabled:opacity-50">{cancelLabel}</button>
          <button type="button" disabled={busy} onClick={onConfirm}
            className={cn('h-9 rounded-ctl px-3 text-sm font-medium disabled:opacity-60', danger ? 'bg-bad text-[color:var(--bg)]' : 'bg-accent text-accent-fg')}>
            {busy ? (busyLabel ?? `${confirmLabel}…`) : error ? 'Retry' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Mount once (AppShell, test Providers). Renders the dialog opened by confirmAction(). */
export function ConfirmHost() {
  const s = useSyncExternalStore(confirmStore.sub, confirmStore.get);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setBusy(false); setErr(null); }, [s?.key]);
  if (!s) return null;
  const close = (ok: boolean) => { if (confirmStore.get()?.key === s.key) confirmStore.set(null); s.resolve(ok); };
  const go = async () => {
    if (busy) return;
    if (!s.run) return close(true);
    setBusy(true); setErr(null);
    try { await s.run(); close(true); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  return <ConfirmDialog open title={s.title} body={s.body} confirmLabel={s.confirmLabel} cancelLabel={s.cancelLabel} danger={s.danger} busy={busy} busyLabel={s.busyLabel} error={err} onConfirm={go} onCancel={() => { if (!busy) close(false); }} />;
}

/* ───────────── notifications ───────────── */
export type NoticeTone = 'ok' | 'bad' | 'progress' | 'info';
export interface Notice { id: string; tone: NoticeTone; title: string; detail?: ReactNode; action?: { label: string; onClick: () => void } }
const notices = store<Notice[]>([]);
const timers = new Map<string, ReturnType<typeof setTimeout>>();
let nid = 0;
export const SUCCESS_MS = 6000;
export function dismiss(id: string) { clearTimeout(timers.get(id)); timers.delete(id); notices.set((l) => l.filter((n) => n.id !== id)); }
/** Show (or, with an existing id, replace) a notification. Returns its id. */
export function notify(n: Omit<Notice, 'id'> & { id?: string }): string {
  const id = n.id ?? `n${++nid}`;
  const next: Notice = { ...n, id };
  notices.set((l) => { const rest = l.filter((x) => x.id !== id); return [...rest, next].slice(-3); });
  clearTimeout(timers.get(id)); timers.delete(id);
  if (n.tone === 'ok' || n.tone === 'info') timers.set(id, setTimeout(() => dismiss(id), SUCCESS_MS));
  return id;
}
export const useNotices = () => useSyncExternalStore(notices.sub, notices.get);
/** Test helper: clear every notification and dialog. */
export function resetFeedback() { notices.get().forEach((n) => dismiss(n.id)); const c = confirmStore.get(); if (c) { confirmStore.set(null); c.resolve(false); } }

/** Mount once. Bottom right on wide screens, top on phones; polite live region. */
export function Toaster() {
  const list = useNotices();
  return (
    <div role="region" aria-label="Notifications" className="pointer-events-none fixed inset-x-3 top-14 z-[80] flex flex-col gap-2 md:inset-x-auto md:bottom-5 md:right-5 md:top-auto md:w-[380px]">
      <div aria-live="polite" className="contents">
        {list.map((n) => (
          <div key={n.id} role={n.tone === 'bad' ? 'alert' : 'status'}
            className={cn('pointer-events-auto grid grid-cols-[1fr_auto] gap-x-3 gap-y-0.5 rounded-lg bg-[#0E1320] px-3.5 py-3 text-sm text-white shadow-pop', n.tone === 'bad' && 'border-l-4 border-l-[#ff6b75]')}>
            <span className="font-medium">{n.tone === 'ok' ? '✓ ' : ''}{n.title}</span>
            <span className="flex items-start gap-2">
              {n.action && <button type="button" className="text-[#9DB7FF] hover:underline" onClick={() => { n.action!.onClick(); if (n.tone !== 'progress') dismiss(n.id); }}>{n.action.label}</button>}
              {n.tone !== 'progress' && <button type="button" aria-label="Dismiss" className="text-[#B7C1D6] hover:text-white" onClick={() => dismiss(n.id)}><X size={14} /></button>}
            </span>
            {n.detail && <span className="col-span-2 text-xs text-[#B7C1D6]">{n.detail}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
