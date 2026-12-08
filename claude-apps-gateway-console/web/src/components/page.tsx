import { type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { RANGES, useRange } from '@/lib/range';
import { keepRange, useNavMatch } from '@/shell/nav';
import { cn } from './ui';

export interface Crumb { label: ReactNode; to?: string }

/** `Access / Policies / Everyone (base)`: links carry only ?range=; the last item is the current page. */
export function Breadcrumbs({ items }: { items: Crumb[] }) {
  const { search } = useLocation();
  return (
    <nav aria-label="Breadcrumb" className="min-w-0 text-xs text-fg-3">
      <ol className="flex items-center gap-1.5 flex-wrap">
        {items.map((it, i) => {
          const last = i === items.length - 1;
          return (
            <li key={i} className="flex items-center gap-1.5 min-w-0">
              {i > 0 && <span aria-hidden>/</span>}
              {last ? <span aria-current="page" className="text-fg-2 truncate">{it.label}</span>
                : it.to ? <Link to={keepRange(it.to, search)} className="hover:text-fg">{it.label}</Link>
                : <span>{it.label}</span>}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** Global time range (URL ?range=), shown only in the header of time-based pages. */
export function RangePicker() {
  const { range, setRange } = useRange();
  return (
    <div role="radiogroup" aria-label="Time range" className="flex items-center h-8 rounded-ctl bg-panel-2 border border-line p-0.5 text-sm">
      {RANGES.map((r) => (
        <button key={r} type="button" role="radio" aria-checked={range === r} onClick={() => setRange(r)} className={cn('px-2 h-7 rounded-[6px] font-medium', range === r ? 'bg-panel text-fg shadow-sm' : 'text-fg-3 hover:text-fg')}>{r}</button>
      ))}
    </div>
  );
}

export interface PageHeaderProps {
  crumbs: Crumb[]; title: ReactNode; lede?: ReactNode; chips?: ReactNode;
  back?: { to: string; label: string }; actions?: ReactNode; showRange?: boolean;
}

/** Breadcrumb row (+ Back), h1, one-line lede, optional chips; actions and the range picker on the right. */
export function PageHeader({ crumbs, title, lede, chips, back, actions, showRange }: PageHeaderProps) {
  const { search } = useLocation();
  return (
    <header className="flex min-w-0 flex-col gap-3 md:flex-row md:items-start md:justify-between md:gap-4">
      {/* Below md the actions drop under the title, so the title and lede keep the full width. */}
      <div className="min-w-0">
        <div className="flex items-center gap-3 min-w-0">
          <Breadcrumbs items={crumbs} />
          {back && <Link to={keepRange(back.to, search)} className="shrink-0 text-sm text-accent hover:underline">← {back.label}</Link>}
        </div>
        <h1 className="page-title truncate mt-1.5">{title}</h1>
        {lede && <p className="lede mt-1">{lede}</p>}
        {chips && <div className="mt-3 flex flex-wrap items-center gap-2">{chips}</div>}
      </div>
      {(actions || showRange) && <div className="flex flex-wrap items-center gap-2 md:shrink-0 md:flex-nowrap md:pt-5">{actions}{showRange && <RangePicker />}</div>}
    </header>
  );
}

/** Page chrome with nav-derived defaults: header, then the content. The sidebar is the only page navigation, so there's no section tab bar. */
export function Page({ title, lede, crumbs, chips, back, actions, children }: {
  title?: ReactNode; lede?: ReactNode; crumbs?: Crumb[]; chips?: ReactNode; back?: { to: string; label: string }; actions?: ReactNode; children: ReactNode;
}) {
  const { section, page, isDetail } = useNavMatch();
  const defaultCrumbs: Crumb[] = section ? [{ label: section.label, to: section.pages[0].to }, { label: page.label, to: page.to }] : [{ label: page.label }];
  const showRange = isDetail ? !!page.detail?.timeBased : !!page.timeBased;
  return (
    <div className="space-y-6">
      <PageHeader crumbs={crumbs ?? defaultCrumbs} title={title ?? page.label} lede={lede ?? page.lede} chips={chips} back={back} actions={actions} showRange={showRange} />
      <div className="space-y-6">{children}</div>
    </div>
  );
}
