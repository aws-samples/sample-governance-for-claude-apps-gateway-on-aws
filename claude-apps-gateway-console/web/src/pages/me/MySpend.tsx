// My spend (/my/spend): a person's own cap, spend this month, pace, warnings, and a request
// for a higher cap. Members see only this page, in MemberApp; admins and viewers reach it in the console too.
// Everything shown is the caller's own: the API takes the person from the sign-in token.
// Layout: a summary card (cap ring, status, figures), then the request card and history beside notifications and
// how the cap works.
import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight, Ban, BellRing, CalendarClock, CircleCheck, Clock, History as HistoryIcon, Hourglass, Info, Layers, RotateCcw, Send, Wallet, XCircle } from 'lucide-react';
import { Badge, Panel, Provenance, Rows, Skeleton, Unavailable, cn } from '@/components/ui';
import { errorText } from '@/components/feedback';
import { SOURCE_LABEL, STATUS_LABEL, TYPE_LABEL, usd, utcDay, useMarkRead, useMyInbox, useMySpend, type MySpend as MySpendData, type Notice, type QuotaRequest, type WithDecision } from '@/lib/quota';
import { CapRing, type RingTone } from './CapRing';
import { AMOUNT_ID, FORM_ID, RequestCard } from './RequestCard';
import { paceOf, type Pace } from './pace';

const money = (n: number | null | undefined) => (n == null ? 'no cap' : `$${n.toFixed(2)}`);
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const shortDay = (iso: string, utc = false) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(utc ? { timeZone: 'UTC' } : {}) });
const monthName = (key: string) => new Date(`${key}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
const andList = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`);
const STATUS_SEV = { pending: 'info', approved: 'ok', auto_approved: 'ok', denied: 'bad', cancelled: 'off', expired: 'off' } as const;

export function MySpend() {
  const s = useMySpend();
  if (s.error && !s.data) return <Unavailable title="Your spend is unavailable" message={errorText(s.error)} />;
  if (!s.data) return <Loading />;
  const d = s.data;
  const pace = d.standing ? paceOf(d.standing.spendUsd, d.standing.capUsd, d.periodStartsAt ?? `${d.periodKey}-01T00:00:00Z`, d.periodEndsAt) : null;
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-[-0.01em] text-fg">My spend</h1>
        <p className="mt-1 text-fg-2">What you've spent on Claude through the gateway this month, and how to ask for a higher cap.</p>
      </header>
      <Summary d={d} pace={pace} />
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-6">
          <RequestCard d={d} />
          <History rows={d.history} />
        </div>
        <div className="min-w-0 space-y-6">
          <Inbox />
          <About d={d} />
        </div>
      </div>
    </div>
  );
}

function Loading() {
  return (
    <div className="space-y-6" aria-busy>
      <div className="space-y-2"><Skeleton h={32} w={180} /><Skeleton h={18} w={420} /></div>
      <div className="skel rounded-card" style={{ height: 264 }} aria-hidden />
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]"><Panel><Rows n={7} /></Panel><Panel><Rows n={4} /></Panel></div>
    </div>
  );
}

/* ---------- summary ---------- */

interface Status { tone: RingTone; title: string; detail: string }
function statusOf(d: MySpendData, pace: Pace | null): Status {
  const st = d.standing!;
  const ends = utcDay(d.periodEndsAt);
  const left = st.capUsd == null ? null : Math.max(0, st.capUsd - st.spendUsd);
  if (st.blocked) return { tone: 'bad', title: "You've reached your cap", detail: `Claude requests through the gateway are refused until ${ends} (UTC), or until your cap is raised.` };
  if (d.warnings.length) return { tone: 'warn', title: "You're close to your cap", detail: `You've used ${Math.max(...d.warnings)}% or more of your cap: ${money(left)} left until ${shortDay(d.periodEndsAt, true)}.` };
  if (pace?.reachesCapAt) return { tone: 'warn', title: 'On pace to reach your cap', detail: `At your average so far you'd reach it around ${shortDay(pace.reachesCapAt, true)}, before the month resets on ${shortDay(d.periodEndsAt, true)}.` };
  if (st.capUsd == null) return { tone: 'ok', title: 'No cap applies to you', detail: 'Your spend is still metered, but nothing limits it this month.' };
  return { tone: 'ok', title: "You're within your cap", detail: pace?.projectedUsd != null ? `At your average so far you'd spend about ${money(pace.projectedUsd)} by ${shortDay(d.periodEndsAt, true)}.` : `${money(left)} left this month.` };
}

const TONE_TEXT: Record<RingTone, string> = { ok: 'text-[var(--hero-ok)]', warn: 'text-[var(--hero-warn)]', bad: 'text-[var(--hero-err)]' };
const TONE_ICON: Record<RingTone, typeof CircleCheck> = { ok: CircleCheck, warn: AlertTriangle, bad: Ban };
const HERO_CHIP = 'inline-flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 text-xs font-medium text-fg';

function Stat({ label, value, sub, tone }: { label: string; value: string; sub: string; tone?: RingTone }) {
  return (
    <div className="min-w-0 border-l border-line pl-4">
      <div className="text-xs font-medium text-fg-3">{label}</div>
      <div className={cn('mt-1 text-xl font-semibold tabular-nums leading-tight', tone ? TONE_TEXT[tone] : 'text-fg')}>{value}</div>
      <div className="mt-0.5 truncate text-xs text-fg-3" title={sub}>{sub}</div>
    </div>
  );
}

function askNow() {
  document.getElementById(FORM_ID)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  window.setTimeout(() => document.getElementById(AMOUNT_ID)?.focus({ preventScroll: true }), 300);
}

function Summary({ d, pace }: { d: MySpendData; pace: Pace | null }) {
  const st = d.standing;
  const thresholds = d.thresholds ?? [];
  const head = (
    <div className="flex flex-wrap items-center justify-between gap-2 px-6 pt-5">
      <div className="flex items-center gap-2 text-sm font-medium text-fg-2"><Wallet size={15} aria-hidden />{monthName(d.periodKey)} · monthly cap</div>
      <div className="flex items-center gap-2">
        {d.openRequest && <span className={HERO_CHIP}><Hourglass size={12} aria-hidden />Request waiting · {usd(d.openRequest.requestedCapCents)}</span>}
        <span className={HERO_CHIP}><RotateCcw size={12} aria-hidden />{d.resets} (UTC)</span>
        <Provenance source="The gateway's spend meter, read when you open this page and every minute after."
          note="The daily average is your spend so far divided by the days so far this month. The month-end figure and the date you'd reach your cap carry that average forward; they aren't a forecast." />
      </div>
    </div>
  );
  if (!st) {
    return (
      <section className="panel hero-surface panel-hero overflow-hidden">
        {head}
        <div className="flex items-start gap-4 px-6 pb-7 pt-6">
          <span className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-white/10 text-fg-2" aria-hidden><Info size={20} /></span>
          <div>
            <h2 className="text-lg font-semibold text-fg">No spend metered yet</h2>
            <p className="mt-1 max-w-prose text-fg-2">Once you use Claude through the gateway, your spend and cap show here.</p>
          </div>
        </div>
      </section>
    );
  }
  const status = statusOf(d, pace);
  const Icon = TONE_ICON[status.tone];
  const capped = st.capUsd != null;
  const left = capped ? Math.max(0, st.capUsd! - st.spendUsd) : null;
  const pct = st.utilization == null ? null : Math.round(st.utilization * 100);
  const over = pace?.projectedUsd != null && capped && pace.projectedUsd > st.capUsd!;
  const ends = shortDay(d.periodEndsAt, true);
  return (
    <section className="panel hero-surface panel-hero overflow-hidden" aria-labelledby="spend-status">
      {head}
      <div className="grid items-center gap-x-8 gap-y-6 px-6 pb-6 pt-5 md:grid-cols-[auto_minmax(0,1fr)]">
        <div className="mx-auto md:mx-0">
          <CapRing value={st.utilization ?? 0} tone={status.tone} thresholds={capped ? thresholds : []} monthShare={pace?.monthShare ?? null}>
            {capped
              ? <div><div className="text-3xl font-semibold tabular-nums leading-none text-fg">{pct}%</div><div className="mt-1.5 text-xs text-fg-3">of your cap</div></div>
              : <div><div className="text-lg font-semibold text-fg">No cap</div><div className="mt-1 text-xs text-fg-3">this month</div></div>}
          </CapRing>
        </div>
        <div className="min-w-0">
          <div className="flex items-start gap-2.5">
            <Icon size={20} className={cn('mt-1 shrink-0', TONE_TEXT[status.tone])} aria-hidden />
            <div className="min-w-0">
              <h2 id="spend-status" className="text-xl font-semibold text-fg">{status.title}</h2>
              <p className="mt-1 max-w-[60ch] text-fg-2">{status.detail}</p>
            </div>
          </div>
          <div className="mt-6 grid grid-cols-2 gap-y-5 sm:grid-cols-4">
            <Stat label="Spent" value={money(st.spendUsd)} sub={capped ? `of ${money(st.capUsd)} this month` : 'this month'} />
            <Stat label="Left" value={left == null ? '—' : money(left)} sub={left == null ? 'no cap' : `until ${ends}`} tone={st.blocked ? 'bad' : undefined} />
            <Stat label="Daily average" value={pace ? money(pace.dailyUsd) : '—'} sub={pace ? `over ${Math.max(1, Math.floor(pace.daysElapsed))} of ${Math.round(pace.daysTotal)} days` : ''} />
            {/* At the cap the gateway refuses requests, so a month-end figure past it would never happen. */}
            {st.blocked
              ? <Stat label={`By ${ends}`} value="—" sub="requests refused at the cap" />
              : <Stat label={`By ${ends}`} value={pace?.projectedUsd != null ? money(pace.projectedUsd) : '—'} sub={pace?.projectedUsd == null ? 'too early to tell' : !capped ? 'at your average' : over ? 'more than your cap' : 'within your cap'} tone={over ? 'warn' : undefined} />}
          </div>
          {(d.canRequest.ok || d.temporary) && (
            <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-3">
              {d.canRequest.ok && (
                <button type="button" onClick={askNow} className="inline-flex h-9 items-center gap-1.5 rounded-ctl bg-[var(--hero-text)] px-4 text-sm font-semibold text-[var(--hero-from)] hover:opacity-90">
                  Ask for a higher cap<ArrowRight size={14} aria-hidden />
                </button>
              )}
              {d.temporary && (
                <p className="flex items-center gap-2 text-sm text-fg-2"><Clock size={14} className="shrink-0" aria-hidden />
                  Raised for this month only. On {utcDay(d.temporary.until)} (UTC) your cap goes back to {d.temporary.restoreRemove ? 'your group or organization cap' : money(d.temporary.restoresToUsd)}.</p>
              )}
            </div>
          )}
        </div>
      </div>
      {capped && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-line px-6 py-3 text-xs text-fg-3">
          {pace && <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full border-[1.5px] border-[var(--hero-text)]" aria-hidden />Today, {Math.round(pace.monthShare * 100)}% through the month</span>}
          {thresholds.length > 0 && <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-px bg-[var(--fg-3)]" aria-hidden />Warnings at {andList(thresholds.map((t) => `${t}%`))}</span>}
        </div>
      )}
    </section>
  );
}

/* ---------- history ---------- */

function History({ rows }: { rows: Array<WithDecision<QuotaRequest>> }) {
  const past = rows.filter((r) => r.status !== 'pending');
  if (!past.length) return null;
  return (
    <Panel icon={HistoryIcon} title="Your earlier requests" pad={false}>
      <div className="overflow-x-auto">
        <table className="tbl w-full">
          <thead><tr><th scope="col">Sent</th><th scope="col">Asked for</th><th scope="col">Outcome</th><th scope="col">Note from the admin</th></tr></thead>
          <tbody>
            {past.map((r) => (
              <tr key={r.id} className="align-top">
                <td className="whitespace-nowrap text-fg-2">{day(r.createdAt)}</td>
                <td className="whitespace-nowrap"><div className="font-medium tabular-nums text-fg">{usd(r.requestedCapCents)}</div><div className="text-xs text-fg-3">from {usd(r.currentCapCents)}</div></td>
                <td className="whitespace-nowrap"><Badge sev={STATUS_SEV[r.status]}>{STATUS_LABEL[r.status]}</Badge>{r.decision?.approvalType && <div className="mt-1 text-xs text-fg-3">{TYPE_LABEL[r.decision.approvalType]}{r.decision.capCents != null ? `, ${usd(r.decision.capCents)}` : ''}</div>}</td>
                <td className="min-w-[200px] whitespace-normal break-words text-fg-2">{r.decision?.note ?? <span className="text-fg-3">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

/* ---------- side rail ---------- */

function Inbox() {
  const inbox = useMyInbox(); const mark = useMarkRead('me');
  const unread = (inbox.data?.rows ?? []).filter((n) => !n.readAt).map((n) => n.id);
  // Seen once shown: mark read after a moment, so the count clears.
  useEffect(() => { if (unread.length) { const t = setTimeout(() => mark.run(unread).catch(() => undefined), 2000); return () => clearTimeout(t); } }, [unread.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const rows = inbox.data?.rows ?? [];
  return (
    <Panel icon={BellRing} title="Notifications" right={unread.length ? <Badge sev="info">{unread.length} new</Badge> : null}>
      {!inbox.data ? <Rows n={2} /> : rows.length === 0
        ? <p className="text-sm text-fg-3">Nothing yet. Decisions on your requests and cap warnings show here.</p>
        : <NoticeList rows={rows} />}
    </Panel>
  );
}

const NOTICE_TONE = { info: 'bg-info/15 text-info', warn: 'bg-warn/15 text-warn', bad: 'bg-bad/15 text-bad' } as const;
/** By kind where it says more than the severity (a decision, a cap that went back), else by severity. */
const KIND_ICON: Record<string, typeof Layers> = { 'request.decided': Send, 'request.auto_approved': CircleCheck, 'revert.done': RotateCcw };
const NOTICE_ICON = { info: BellRing, warn: AlertTriangle, bad: XCircle } as const;
/** `linkable`: a notice with a link (the admin's: the request, or the queue for a digest) opens it from its title. */
export function NoticeList({ rows, linkable }: { rows: Notice[]; linkable?: boolean }) {
  return (
    <ul className="-mx-2 space-y-0.5">
      {rows.map((n) => {
        const Icon = KIND_ICON[n.kind] ?? NOTICE_ICON[n.severity];
        const tone = NOTICE_TONE[n.severity];
        const title = <span className={cn('text-sm text-fg', !n.readAt && 'font-semibold')}>{n.title}</span>;
        return (
          <li key={n.id} className="flex gap-3 rounded-ctl px-2 py-2.5">
            <span className={cn('mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full', tone)} aria-hidden><Icon size={14} /></span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2">
                {linkable && n.link ? <Link to={n.link} className="hover:[&>span]:text-accent">{title}</Link> : title}
                <time dateTime={n.createdAt} className="shrink-0 text-xs text-fg-3">{day(n.createdAt)}</time>
              </div>
              <p className="mt-0.5 whitespace-pre-wrap break-words text-sm text-fg-2">{n.body}</p>
            </div>
            {!n.readAt && <span className="mt-2 h-2 w-2 shrink-0 rounded-full bg-accent" role="img" aria-label="Unread" />}
          </li>
        );
      })}
    </ul>
  );
}

function About({ d }: { d: MySpendData }) {
  const st = d.standing;
  const thresholds = d.thresholds ?? [];
  const items: Array<{ icon: typeof Layers; text: string }> = [
    ...(st ? [{ icon: Layers, text: st.capUsd == null ? 'No cap applies to you.' : `Your cap is ${SOURCE_LABEL[st.source]}${st.sourceGroup ? ` (${st.sourceGroup})` : ''}.` }] : []),
    { icon: CalendarClock, text: `It resets on ${utcDay(d.periodEndsAt)} at 00:00 UTC.` },
    ...(thresholds.length ? [{ icon: BellRing, text: `This page warns you at ${andList(thresholds.map((t) => `${t}%`))} of your cap. The admin sets these.` }] : []),
    { icon: Ban, text: 'At the cap, the gateway refuses Claude requests, and its message links to this page.' },
    { icon: Send, text: `Up to ${d.limits.maxRequestsPerPeriod} requests a month. Withdrawn requests don't count.` },
  ];
  return (
    <Panel icon={Info} title="How your cap works">
      <ul className="space-y-3 text-sm text-fg-2">
        {items.map((it) => <li key={it.text} className="flex gap-3"><it.icon size={15} className="mt-0.5 shrink-0 text-fg-3" aria-hidden /><span>{it.text}</span></li>)}
      </ul>
    </Panel>
  );
}
