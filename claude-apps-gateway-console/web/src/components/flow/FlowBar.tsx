// The change flow: every config change goes Edit → Gateway check → Save version →
// Build image → Deploy. One card shows it from the first edit to the deploy: a tracker of the steps (done, current,
// running, failed, still to come) and a bar whose right end holds exactly one filled button, the next step (or none
// when nothing can be done here). Every disabled button's reason is in the bar's text, not only in a tooltip.
//
// The tracker never scrolls sideways; it adapts to its own width: with about 196 px per step every step is named with a
// status line under it (980 px for five), with 140 px per step every step is named, from 460 px only the current one
// is, and narrower it shows "Step n of N" with progress segments and the bar stacked under it.
import type { ReactNode } from 'react';
import { Check, Loader2, X } from 'lucide-react';
import { cn } from '@/components/ui';
import { useWidth } from '@/lib/useWidth';

export type StepState = 'done' | 'current' | 'running' | 'failed' | 'todo';
export interface FlowStep { label: string; sub?: ReactNode; state: StepState }
/** The five steps of a config change, in order. */
export const CHANGE_STEPS = ['Edit', 'Gateway check', 'Save version', 'Build image', 'Deploy'] as const;

/** The flow's own buttons: one filled (the next step) and outlined secondaries, both 36 px. */
export const FLOW_PRIMARY = 'inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-ctl bg-accent px-4 text-sm font-semibold text-accent-fg hover:opacity-95 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';
export const FLOW_BTN = 'inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-ctl border border-line bg-panel px-3 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
export const FLOW_DANGER = 'inline-flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-ctl bg-bad px-4 text-sm font-semibold text-[color:var(--bg)] disabled:opacity-50';

const STATE_TEXT: Record<StepState, string> = { done: 'done', current: 'next', running: 'in progress', failed: 'needs attention', todo: 'not yet' };

type Mode = 'full' | 'labels' | 'current' | 'compact';
/** Room per step: ~196 px names a step with its status line, ~140 px names it. */
const modeFor = (w: number | null, n: number): Mode => (w == null || w >= n * 196 ? 'full' : w >= n * 140 ? 'labels' : w >= 460 ? 'current' : 'compact');

function Dot({ n, state }: { n: number; state: StepState }) {
  return (
    <span aria-hidden className={cn('grid h-[26px] w-[26px] shrink-0 place-items-center rounded-full text-xs font-bold',
      state === 'done' && 'bg-accent text-accent-fg',
      state === 'current' && 'bg-accent text-accent-fg ring-4 ring-accent/15',
      state === 'running' && 'border-2 border-accent bg-panel text-accent',
      state === 'failed' && 'bg-bad text-[color:var(--bg)]',
      state === 'todo' && 'border border-line-strong bg-panel text-fg-2')}>
      {state === 'done' ? <Check size={14} strokeWidth={3} /> : state === 'failed' ? <X size={14} strokeWidth={3} /> : state === 'running' ? <Loader2 size={14} className="animate-spin" /> : n}
    </span>
  );
}

/** The steps, numbered from `first` (Deployment shows steps 3–5 of a saved version with the draft flow's numbers). */
export function FlowTracker({ steps, first = 1, width }: { steps: FlowStep[]; first?: number; width?: number | null }) {
  const mode = modeFor(width ?? null, steps.length);
  const at = Math.max(0, steps.findIndex((s) => s.state === 'current' || s.state === 'running' || s.state === 'failed'));
  const total = first - 1 + steps.length;
  if (mode === 'compact') {
    const s = steps[at];
    return (
      <div className="px-4 pt-3">
        <div className="flex items-center gap-3 text-xs">
          <span className={cn('font-semibold', s?.state === 'failed' ? 'text-bad' : 'text-accent')}>Step {first + at} of {total}</span>
          <span className="ml-auto flex gap-1" aria-hidden>{steps.map((x, i) => <span key={i} className={cn('h-1 w-5 rounded-full', x.state === 'done' ? 'bg-accent' : x.state === 'failed' ? 'bg-bad' : i === at ? 'bg-accent/60' : 'bg-line')} />)}</span>
        </div>
        <div className="mt-0.5 text-sm font-semibold text-fg">{s?.label}{s?.sub ? <span className="font-normal text-fg-3"> · {s.sub}</span> : null}</div>
      </div>
    );
  }
  return (
    <ol aria-label="Steps" className="flex items-start px-4 pt-3 pb-2.5">
      {steps.map((s, i) => {
        const n = first + i;
        const named = mode !== 'current' || i === at;
        const live = s.state === 'current' || s.state === 'running' || s.state === 'failed';
        return (
          <li key={s.label} aria-current={live ? 'step' : undefined} className={cn('flex items-start', i < steps.length - 1 && 'min-w-0 flex-1')}>
            <span className="flex shrink-0 items-start gap-2" title={named ? undefined : `${s.label}${typeof s.sub === 'string' ? ` · ${s.sub}` : ''}`}>
              <Dot n={n} state={s.state} />
              <span className={cn(named ? 'block' : 'sr-only', 'pt-[1px]')}>
                <span className={cn('block whitespace-nowrap text-sm font-semibold leading-4', s.state === 'failed' ? 'text-bad' : live ? 'text-fg' : 'text-fg-2')}>
                  <span className="sr-only">Step {n}: </span>{s.label}<span className="sr-only"> ({STATE_TEXT[s.state]})</span>
                </span>
                {mode === 'full' && s.sub != null && <span className={cn('block whitespace-nowrap text-xs leading-4', s.state === 'failed' ? 'text-bad' : live ? 'text-accent' : 'text-fg-3')}>{s.sub}</span>}
              </span>
            </span>
            {i < steps.length - 1 && <span aria-hidden className={cn('mx-2.5 mt-3 h-0.5 min-w-3 flex-1 rounded-full', s.state === 'done' ? 'bg-accent' : 'bg-line')} />}
          </li>
        );
      })}
    </ol>
  );
}

export interface FlowBarProps {
  steps: FlowStep[];
  /** Number of the first step drawn (1 for the draft flow, 3 on a saved version). */
  first?: number;
  /** "Step 2 of 5" in front of the message, for the step the button runs. */
  kicker?: ReactNode;
  message: ReactNode;
  /** Secondary actions first, the one filled button last. */
  actions?: ReactNode;
  tone?: 'plain' | 'ok' | 'bad' | 'warn';
  className?: string;
  /** role="status" on the message (one per page; the draft editors' tests and screen readers rely on it). */
  status?: boolean;
  label?: string;
}

/** Tracker + next-step bar in one card. */
export function FlowBar({ steps, first, kicker, message, actions, tone = 'plain', className, status, label = 'Change progress' }: FlowBarProps) {
  const [w, ref] = useWidth<HTMLElement>();
  const narrow = w != null && w < 460;
  return (
    // `!`: .panel is declared after Tailwind's utilities, so a plain border-l-* would lose to it.
    <section ref={ref} aria-label={label} className={cn('panel', tone === 'ok' && '!border-l-[3px] !border-l-ok', tone === 'bad' && '!border-l-[3px] !border-l-bad', tone === 'warn' && '!border-l-[3px] !border-l-warn', className)}>
      <FlowTracker steps={steps} first={first} width={w} />
      <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line px-4 py-2.5', narrow && 'flex-col items-stretch')}>
        <div role={status ? 'status' : undefined} aria-live="polite" className="min-w-0 flex-1 text-sm text-fg-2">
          {kicker && <span className="font-semibold text-accent">{kicker} · </span>}{message}
        </div>
        {actions && <div className={cn('flex flex-wrap items-center gap-2', narrow && '[&>*]:flex-1 [&>*]:justify-center')}>{actions}</div>}
      </div>
    </section>
  );
}
