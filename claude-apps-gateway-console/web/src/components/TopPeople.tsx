import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Trophy } from 'lucide-react';
import { useApi, type UsageTopResp } from '@/lib/api';
import { keepRange } from '@/shell/nav';
import { useRange } from '@/lib/range';
import { fmtCompact, fmtInt, fmtPct, fmtUsd } from '@/lib/format';
import { Avatar, Badge, Empty, Panel, Skeleton, cn } from './ui';
import { StillReading, errorText } from './feedback';

/** What a top-people list ranks by. Est. spend, tokens and sessions are client telemetry; requests are the audit log. */
export type RankBy = 'cost' | 'tokens' | 'requests' | 'sessions';
export const RANK_BY: RankBy[] = ['cost', 'tokens', 'requests', 'sessions'];
export const RANK_LABEL: Record<RankBy, string> = { cost: 'Est. spend', tokens: 'Tokens', requests: 'Requests', sessions: 'Sessions' };
/** "people with …" / "… of $X …" wording per figure. */
export const RANK_NOUN: Record<RankBy, string> = { cost: 'estimated spend', tokens: 'tokens', requests: 'requests', sessions: 'sessions' };
export const TOP_SIZES = [10, 25, 50] as const;
export type TopSize = (typeof TOP_SIZES)[number];
/** The People column each figure sorts by (People's "Rank by" and the "See all" link). */
export const PEOPLE_SORT: Record<RankBy, string> = { cost: 'USD', tokens: 'Tokens', requests: 'requests', sessions: 'Sessions' };
/** A share as a percentage; under 0.1% (but not zero) reads "<0.1%", never a misleading "0.0%". */
export const fmtShare = (num: number, den: number) => (!den ? '—' : num > 0 && num / den < 0.001 ? '<0.1%' : fmtPct(num, den));
export const formatRank = (by: RankBy, v: number) => (by === 'cost' ? fmtUsd(v) : by === 'tokens' ? fmtCompact(v) : fmtInt(v));
const exact = (by: RankBy, v: number) => (by === 'cost' ? fmtUsd(v) : fmtInt(v));

export interface RankedPerson {
  sub: string | null; email: string | null; value: number;
  /** false: telemetry or audit log only (left, or an email without a directory record); null: not known yet */
  inDirectory: boolean | null;
  /** gateway meter this month, for the colour and the "Spend MTD / cap" column */
  monthToDate: number | null; cap: number | null; utilization: number | null;
}
/** People with a value, highest first; ties by email (then sub) so the order never shuffles between refreshes. */
export function rankPeople<T extends RankedPerson>(rows: T[]): T[] {
  return rows.filter((r) => r.value > 0).sort((a, b) => b.value - a.value || (a.email ?? a.sub ?? '').localeCompare(b.email ?? b.sub ?? ''));
}
const barColour = (u: number | null) => (u == null ? 'bg-fg-3/40' : u >= 1 ? 'bg-bad' : u >= 0.75 ? 'bg-warn' : 'bg-ok');
const capText = (r: RankedPerson) => (r.monthToDate == null ? '—' : `${fmtUsd(r.monthToDate)} / ${r.cap == null ? '—' : fmtUsd(r.cap)}`);

/** Radio buttons in one control (ViewToggle's look). An option with `disabled` (a reason) can't be picked. */
export function Segmented<T extends string>({ options, value, onChange, ariaLabel, className }: { options: Array<{ id: T; label: string; disabled?: string }>; value: T; onChange: (v: T) => void; ariaLabel: string; className?: string }) {
  return (
    <div role="radiogroup" aria-label={ariaLabel} className={cn('flex items-center h-7 rounded-ctl bg-panel-2 border border-line p-0.5 text-sm', className)}>
      {options.map((o) => {
        const active = o.id === value;
        return (
          <button key={o.id} type="button" role="radio" aria-checked={active} disabled={!!o.disabled} title={o.disabled} onClick={() => onChange(o.id)}
            className={cn('inline-flex items-center px-2 h-6 rounded-[6px] font-medium whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed', active ? 'bg-panel text-fg shadow-sm' : 'text-fg-3 hover:text-fg')}>
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Ranked people: rank, person, bar (share of the leader, coloured by spend-cap use), value, share of all and spend
 * this month against the cap. Narrower than 1280 px the last two move into the row's tooltip; under 768 px the bar sits
 * under the name. The footer says how many people the list is the top of and what share of the total they hold.
 */
export function TopPeopleList({ ranked, by, top, total, personHref, allHref }: {
  ranked: RankedPerson[]; by: RankBy; top: number; total: number;
  personHref: (sub: string) => string; allHref: string;
}) {
  const rows = ranked.slice(0, top);
  const lead = Math.max(1e-9, rows[0]?.value ?? 0);
  const shown = rows.reduce((a, r) => a + r.value, 0);
  const noun = RANK_NOUN[by];
  return (
    <div className="min-w-0">
      <div className="hidden xl:grid grid-cols-[24px_28px_minmax(160px,1fr)_minmax(80px,2fr)_96px_72px_140px] gap-3 pb-1 text-xs text-fg-3">
        <span className="text-right">#</span><span /><span>Person</span><span>Share of the leader · colour = spend-cap use</span>
        <span className="text-right">{RANK_LABEL[by]}</span><span className="text-right">Share of all</span><span className="text-right">Spend MTD / cap</span>
      </div>
      <ol className="divide-y divide-line" aria-label={`Top ${rows.length} by ${noun}`}>
        {rows.map((r, i) => {
          const who = r.email || r.sub || '?';
          const name = r.email || (r.sub ? `${r.sub.slice(0, 8)}…` : '—');
          const share = total ? r.value / total : 0;
          const bar = <span className="block h-2 rounded-full bg-panel-2 overflow-hidden" aria-hidden><span className={cn('block h-full rounded-full', barColour(r.utilization))} style={{ width: `${Math.max(0, Math.min(100, (100 * r.value) / lead))}%` }} /></span>;
          const person: ReactNode = (
            <span className="min-w-0 leading-tight">
              <span className="flex items-center gap-2 min-w-0">
                {r.sub ? <Link to={personHref(r.sub)} className="truncate text-sm font-medium text-fg hover:text-accent">{name}</Link> : <span className="truncate text-sm font-medium text-fg">{name}</span>}
                {r.inDirectory === false && <Badge sev="off" className="shrink-0">Not in directory</Badge>}
              </span>
              <span className="md:hidden mt-1 block">{bar}</span>
            </span>
          );
          return (
            <li key={r.sub ?? r.email ?? i} title={`${exact(by, r.value)} · ${fmtShare(r.value, total)} of all · spend this month ${capText(r)}`}
              className="grid grid-cols-[24px_minmax(0,1fr)_auto] md:grid-cols-[24px_28px_minmax(140px,1fr)_minmax(80px,2fr)_96px] xl:grid-cols-[24px_28px_minmax(160px,1fr)_minmax(80px,2fr)_96px_72px_140px] items-center gap-3 min-h-10 py-1.5">
              <span className="text-xs text-fg-3 tabular-nums text-right">{i + 1}</span>
              <Avatar name={who} size={24} className="hidden md:inline-grid" />
              {person}
              <span className="hidden md:block">{bar}</span>
              <span className="text-right text-sm font-semibold tabular-nums text-fg">{formatRank(by, r.value)}</span>
              <span className="hidden xl:block text-right text-sm tabular-nums text-fg-2">{fmtShare(share, 1)}</span>
              <span className="hidden xl:block text-right text-sm tabular-nums text-fg-2">{capText(r)}</span>
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 pt-3 text-sm">
        <span className="text-fg-2">
          {ranked.length <= top ? `All ${fmtInt(ranked.length)} ${ranked.length === 1 ? 'person' : 'people'} with ${noun}` : `Top ${fmtInt(rows.length)} of ${fmtInt(ranked.length)} people with ${noun}`}
          {ranked.length > top && <> · together {fmtShare(shown, total)} of {exact(by, total)} {by === 'cost' ? 'estimated spend' : noun}</>}
        </span>
        <Link to={allHref} className="text-accent hover:underline">{by === 'sessions' ? 'See all in People, ranked by sessions →' : `See all ${fmtInt(ranked.length)} in People, ranked by ${noun} →`}</Link>
      </div>
    </div>
  );
}

/** Skeleton rows while a top list loads. */
export function TopPeopleSkeleton({ n = 10 }: { n?: number }) {
  return <div className="space-y-3 py-2" aria-busy="true">{Array.from({ length: n }).map((_, i) => <div key={i} className="flex items-center gap-3"><Skeleton h={12} w={16} /><Skeleton h={12} w={`${30 + ((i * 7) % 20)}%`} /><Skeleton h={8} w="35%" /></div>)}</div>;
}

/**
 * Overview: the top five by estimated spend in the range. The API ranks everyone (/usage/top), so the page downloads
 * five rows, not the whole list. No controls here; "Top people →" opens Usage, where the ranking can change.
 */
export function TopSpendersCard({ className }: { className?: string }) {
  const { range } = useRange();
  const { search } = useLocation();
  const q = useApi<UsageTopResp>('/usage/top', { by: 'cost', n: 5 });
  const d = q.data;
  return (
    <Panel icon={Trophy} title="Top spenders" subtitle={`Estimated spend · last ${range}`} className={className} source="CloudWatch: claude_code.cost.usage" queries={d?.queries}
      right={<Link to={keepRange('/spend/usage?rank=cost#top-people', search)} className="text-accent whitespace-nowrap">Top people →</Link>}>
      {q.error ? <Empty title="Telemetry unavailable" detail={errorText(q.error)} />
        : !d ? <><StillReading reason={q.failureReason} /><TopPeopleSkeleton n={5} /></>
        : d.error ? <Empty title="Telemetry unavailable" detail={d.error} />
        : d.rows.length === 0 ? <Empty title="No telemetry in this range" detail="Only clients that export telemetry through the gateway appear here." />
        : (
          <>
            <ol className="divide-y divide-line" aria-label="Top 5 by estimated spend">
              {d.rows.map((r) => (
                <li key={r.sub ?? r.email ?? r.rank} className="flex items-center gap-3 h-9 text-sm">
                  <span className="w-4 shrink-0 text-right text-xs text-fg-3 tabular-nums">{r.rank}</span>
                  {r.sub ? <Link to={keepRange(`/access/people/${encodeURIComponent(r.sub)}`, search)} className="min-w-0 flex-1 truncate text-fg hover:text-accent">{r.email ?? `${r.sub.slice(0, 8)}…`}</Link> : <span className="min-w-0 flex-1 truncate text-fg">{r.email ?? '—'}</span>}
                  <span className="shrink-0 font-semibold tabular-nums">{fmtUsd(r.value)}</span>
                </li>
              ))}
            </ol>
            <div className="pt-2 text-xs text-fg-3">
              {d.people <= d.rows.length ? `All ${fmtInt(d.people)} ${d.people === 1 ? 'person' : 'people'} with estimated spend` : `Top ${d.rows.length} = ${fmtShare(d.rows.reduce((a, r) => a + r.value, 0), d.total)} of ${fmtUsd(d.total)}`}
            </div>
          </>
        )}
    </Panel>
  );
}
