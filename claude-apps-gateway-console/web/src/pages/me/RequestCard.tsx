// My spend's request card: the form for a higher cap (amount with suggestions, how long,
// why), the tracker for a request that's waiting, or why a request isn't possible now. The API checks everything
// again; these checks only save a round trip.
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowRight, Check, CircleSlash, Hourglass, Info, Send } from 'lucide-react';
import { Badge, Panel, cn } from '@/components/ui';
import { BTN, PRIMARY } from '@/components/policy/edit/DraftsPanel';
import { usd, utcDay, useCancelRequest, useFileRequest, type MySpend, type QuotaRequest } from '@/lib/quota';

export const FORM_ID = 'cap-request';
export const AMOUNT_ID = 'cap-amount';
const money = (n: number) => `$${n.toFixed(2)}`;
/** Characters as the API counts them (code points): an emoji is 1, where String.length
 *  says 2. clipChars keeps at most max of them, never cutting an emoji in half. */
export const chars = (s: string) => [...s].length;
export const clipChars = (s: string, max: number) => (chars(s) > max ? [...s].slice(0, max).join('') : s);
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

/** Round a suggestion up to a step that reads well: $5 under $100, $10 under $500, $50 under $2,000, then $100. */
const nice = (n: number) => { const step = n < 100 ? 5 : n < 500 ? 10 : n < 2000 ? 50 : 100; return Math.ceil(n / step) * step; };
/** Up to three caps to pick from: 1.5×, 2× and 3× the current one (or $25/$50/$100 from nothing), within the maximum. */
export function suggestions(cur: number, max: number): Array<{ usd: number; label: string | null }> {
  const base: Array<[number, string | null]> = cur > 0 ? [[cur * 1.5, '1.5×'], [cur * 2, '2×'], [cur * 3, '3×']] : [[25, null], [50, null], [100, null]];
  const seen = new Set<number>();
  return base.map(([v, label]) => ({ usd: nice(v), label })).filter((s) => s.usd > cur && s.usd <= max && !seen.has(s.usd) && seen.add(s.usd)).slice(0, 3);
}

export function RequestCard({ d }: { d: MySpend }) {
  if (d.openRequest) return <OpenRequest r={d.openRequest} max={d.limits.maxRequestsPerPeriod} />;
  const left = Math.max(0, d.limits.maxRequestsPerPeriod - (d.requestsUsed ?? 0));
  const right = d.standing && d.standing.capUsd != null ? <Badge sev={left ? 'off' : 'warn'}>{left} of {d.limits.maxRequestsPerPeriod} requests left</Badge> : null;
  return (
    <Panel icon={Send} title="Ask for a higher cap" subtitle="An admin decides, or the rules approve it" right={right}>
      {!d.canRequest.ok
        ? <div className="flex items-start gap-3 rounded-ctl bg-panel-2 px-4 py-3 text-sm text-fg-2"><CircleSlash size={16} className="mt-0.5 shrink-0 text-fg-3" aria-hidden /><p>{d.canRequest.reason}</p></div>
        : <RequestForm d={d} />}
    </Panel>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[24px_minmax(0,1fr)] gap-x-3">
      <span className="mt-px grid h-6 w-6 place-items-center rounded-full bg-accent-soft text-xs font-semibold text-accent" aria-hidden>{n}</span>
      <div className="min-w-0">
        <div className="text-sm font-medium text-fg">{title}</div>
        <div className="mt-2">{children}</div>
      </div>
    </div>
  );
}

function RequestForm({ d }: { d: MySpend }) {
  const file = useFileRequest();
  const cur = d.standing?.capUsd ?? 0;
  const [amount, setAmount] = useState(''); const [why, setWhy] = useState(''); const [temp, setTemp] = useState(true);
  const min = d.limits.justification.min, max = d.limits.justification.max;
  const n = Number(amount);
  const picks = useMemo(() => suggestions(cur, d.limits.maxCapUsd), [cur, d.limits.maxCapUsd]);
  const amountProblem = !amount ? 'Enter the monthly cap you want.' : !Number.isFinite(n) || n <= cur ? `Ask for more than your current ${money(cur)}.` : n > d.limits.maxCapUsd ? `At most $${d.limits.maxCapUsd.toLocaleString()}.` : null;
  const whyLen = chars(why.trim());
  const whyProblem = whyLen < min ? `Say why, in at least ${min} characters.` : whyLen > max ? `At most ${max} characters.` : null;
  const problems = [amountProblem, whyProblem].filter(Boolean) as string[];
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (problems.length) return;
    try { await file.run({ requestedCapUsd: n, justification: why.trim(), wantsTemporary: temp }); setAmount(''); setWhy(''); } catch { /* shown below */ }
  };
  const ends = utcDay(d.periodEndsAt);
  return (
    <form id={FORM_ID} onSubmit={submit} className="space-y-6 pt-1" noValidate>
      <Step n={1} title="How much a month?">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={AMOUNT_ID} className="sr-only">New monthly cap (USD)</label>
          <div className="relative">
            <span className="pointer-events-none absolute inset-y-0 left-3 grid place-items-center text-fg-3" aria-hidden>$</span>
            <input id={AMOUNT_ID} inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ''))} placeholder="Amount"
              aria-describedby="cap-now" aria-invalid={!!amount && !!amountProblem}
              className="h-10 w-36 rounded-ctl border border-line bg-panel pl-7 pr-3 text-md font-medium tabular-nums text-fg placeholder:font-normal placeholder:text-fg-3 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20" />
          </div>
          {picks.map((p) => {
            const on = n === p.usd;
            return (
              <button key={p.usd} type="button" onClick={() => setAmount(String(p.usd))} aria-pressed={on}
                className={cn('inline-flex h-10 items-center gap-1.5 rounded-ctl border px-3 text-sm font-medium tabular-nums transition-colors', on ? 'border-accent bg-accent-soft text-accent' : 'border-line bg-panel text-fg hover:border-line-strong')}>
                ${p.usd.toLocaleString()}{p.label && <span className={cn('text-xs font-normal', on ? 'text-accent/80' : 'text-fg-3')}>{p.label}</span>}
              </button>
            );
          })}
        </div>
        <p id="cap-now" className="mt-2 text-xs text-fg-3" aria-live="polite">
          {!amountProblem ? <>From {money(cur)} to <span className="font-medium text-fg">{money(n)}</span> a month (+{money(n - cur)}).</> : <>Now {money(cur)} a month.</>}
        </p>
      </Step>
      <Step n={2} title="For how long?">
        <fieldset className="grid gap-2 sm:grid-cols-2">
          <legend className="sr-only">For how long?</legend>
          {[{ v: true, title: 'The rest of this month', detail: `Ends ${ends} (UTC), then your cap goes back` }, { v: false, title: 'From now on', detail: 'Stays until an admin changes it' }].map((o) => (
            <label key={String(o.v)} className={cn('flex cursor-pointer items-start gap-3 rounded-ctl border p-3 transition-colors', temp === o.v ? 'border-accent bg-accent-soft/60' : 'border-line hover:border-line-strong')}>
              <input type="radio" name="cap-duration" checked={temp === o.v} onChange={() => setTemp(o.v)} className="mt-1 accent-[var(--accent)]" />
              <span className="min-w-0"><span className="block text-sm font-medium text-fg">{o.title}</span><span className="block text-xs text-fg-3">{o.detail}</span></span>
            </label>
          ))}
        </fieldset>
        <p className="mt-2 text-xs text-fg-3">The admin makes the final call on the amount and for how long.</p>
      </Step>
      <Step n={3} title="Why do you need it?">
        <label htmlFor="cap-why" className="sr-only">Why do you need it?</label>
        <textarea id="cap-why" value={why} onChange={(e) => setWhy(clipChars(e.target.value, max))} rows={3}
          placeholder="For example: finishing the payments migration before the quarter closes; the test suite runs on Opus."
          className="block w-full rounded-ctl border border-line bg-panel px-3 py-2 text-sm text-fg placeholder:text-fg-3 focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20" />
        <div className="mt-1 flex justify-between gap-2 text-xs text-fg-3">
          <span>Only admins see this. {min} characters or more.</span>
          <span className={cn('tabular-nums', whyLen && whyLen < min ? 'text-warn' : '')}>{whyLen}/{max}</span>
        </div>
      </Step>
      {problems.length > 0 && (amount || why) && <ul className="space-y-0.5 text-xs text-warn">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
      {file.error && <p role="alert" className="text-sm text-bad">{file.error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
        <p className="flex items-center gap-2 text-xs text-fg-3"><Info size={13} aria-hidden />You'll see the decision here and in your notifications.</p>
        <button type="submit" className={cn(PRIMARY, 'h-9 px-4')} disabled={file.busy || problems.length > 0}>{file.busy ? 'Sending…' : <>Send request<ArrowRight size={14} aria-hidden /></>}</button>
      </div>
    </form>
  );
}

type StepState = 'done' | 'current' | 'todo';
function Tracker({ steps }: { steps: Array<{ label: string; detail?: string; state: StepState }> }) {
  return (
    <ol className="grid grid-cols-4 gap-2" aria-label="Request progress">
      {steps.map((s, i) => (
        <li key={s.label} className="relative min-w-0" aria-current={s.state === 'current' ? 'step' : undefined}>
          {i > 0 && <span className={cn('absolute right-1/2 top-3 h-0.5 w-full', s.state === 'todo' ? 'bg-line' : 'bg-accent')} aria-hidden />}
          <div className="relative flex flex-col items-center text-center">
            <span className={cn('grid h-6 w-6 place-items-center rounded-full border-2',
              s.state === 'done' ? 'border-accent bg-accent text-accent-fg' : s.state === 'current' ? 'border-accent bg-panel text-accent' : 'border-line bg-panel text-fg-3')}>
              {s.state === 'done' ? <Check size={12} strokeWidth={3} aria-hidden /> : s.state === 'current' ? <span className="h-2 w-2 animate-pulse rounded-full bg-accent" aria-hidden /> : null}
            </span>
            <span className={cn('mt-2 text-xs font-medium', s.state === 'todo' ? 'text-fg-3' : 'text-fg')}>{s.label}</span>
            {s.detail && <span className="text-xs text-fg-3">{s.detail}</span>}
          </div>
        </li>
      ))}
    </ol>
  );
}

function OpenRequest({ r, max }: { r: QuotaRequest; max: number }) {
  const cancel = useCancelRequest();
  return (
    <Panel icon={Hourglass} title="Your request is waiting" subtitle={`Sent ${day(r.createdAt)}`} right={<Badge sev="info">With the admin</Badge>}>
      <div id={FORM_ID} className="space-y-5 pt-1">
        <Tracker steps={[
          { label: 'Sent', detail: day(r.createdAt), state: 'done' },
          { label: 'With the admin', detail: 'Waiting', state: 'current' },
          { label: 'Decision', state: 'todo' },
          { label: 'New cap applies', detail: 'When approved', state: 'todo' },
        ]} />
        <div className="rounded-ctl border border-line bg-panel-2/50 p-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-sm text-fg-2">From {usd(r.currentCapCents)}</span>
            <ArrowRight size={14} className="text-fg-3" aria-hidden />
            <span className="text-lg font-semibold tabular-nums text-fg">{usd(r.requestedCapCents)}</span>
            <span className="text-sm text-fg-2">a month</span>
            <Badge sev="off">{r.wantsTemporary ? 'Rest of this month' : 'From now on'}</Badge>
          </div>
          <blockquote className="mt-3 border-l-2 border-line-strong pl-3 text-sm text-fg-2 whitespace-pre-wrap break-words">{r.justification}</blockquote>
          {r.ruleOutcome && !r.ruleOutcome.autoApprove && r.ruleOutcome.reasons.length > 0 && <p className="mt-3 text-xs text-fg-3">Needs an admin: {r.ruleOutcome.reasons.join('; ')}.</p>}
        </div>
        {cancel.error && <p role="alert" className="text-sm text-bad">{cancel.error}</p>}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
          <p className="text-xs text-fg-3">Withdrawing doesn't count toward your {max} requests this month.</p>
          <button type="button" className={BTN} onClick={() => cancel.run(r.id).catch(() => undefined)} disabled={cancel.busy}>{cancel.busy ? 'Withdrawing…' : 'Withdraw request'}</button>
        </div>
      </div>
    </Panel>
  );
}
