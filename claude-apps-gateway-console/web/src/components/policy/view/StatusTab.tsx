import { useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Download } from 'lucide-react';
import { Badge, Empty, Rows, Seg, Unavailable } from '@/components/ui';
import { Fill, Scroll } from '@/components/layout';
import { ago } from '@/lib/format';
import { keepRange } from '@/shell/nav';
import type { PolicyStatusPerson, PolicyStatusResp } from '@/lib/api';
import { toCsv } from '@shared/csv';

type Filter = 'all' | 'fetched' | 'never' | 'behind' | 'denied';
const FILTERS: Record<Filter, (p: PolicyStatusPerson) => boolean> = {
  all: () => true,
  fetched: (p) => p.desktop.fetches + p.code.fetches > 0,
  never: (p) => p.desktop.fetches + p.code.fetches === 0,
  behind: (p) => p.versions.some((v) => v.behindNewestSeen),
  denied: (p) => p.denied > 0,
};

function csv(rows: PolicyStatusPerson[]): string {
  const head = ['email', 'sub', 'desktop_fetches', 'desktop_last_fetch', 'code_fetches', 'code_last_fetch', 'versions', 'denied'];
  return toCsv(head, rows.map((r) => [r.email, r.sub, r.desktop.fetches, r.desktop.lastFetch, r.code.fetches, r.code.lastFetch, r.versions.map((v) => `${v.service} ${v.version}`).join('; '), r.denied]));
}

function Kpi({ label, value, sub }: { label: string; value: string; sub: string }) {
  return <div className="panel px-4 py-3"><div className="kicker">{label}</div><div className="mt-1 text-lg font-semibold tabular-nums text-fg">{value}</div><div className="text-xs text-fg-3">{sub}</div></div>;
}

/** Status: who resolves to this policy and whether their clients picked it up. Delivery, not confirmation. */
export function StatusTab({ q, policyIndex }: { q: { data?: PolicyStatusResp; error: unknown; isLoading: boolean }; policyIndex: number }) {
  const { search } = useLocation();
  const [filter, setFilter] = useState<Filter>('all');
  const [who, setWho] = useState('');
  const d = q.data;
  const rows = useMemo(() => (d?.people ?? []).filter(FILTERS[filter]).filter((p) => !who || (p.email ?? p.sub).toLowerCase().includes(who.toLowerCase())), [d, filter, who]);
  if (q.error) return <Unavailable title="Status unavailable" message="The people directory or the audit log couldn't be read." />;
  if (!d) return <Rows n={6} />;
  if (!d.membershipKnown) return <Empty title="Membership unknown" detail="Groups come from your identity provider's token, which the Admin Center doesn't receive, so it can't list who resolves to this group policy." />;
  const t = d.totals;
  const download = () => {
    const url = URL.createObjectURL(new Blob([csv(rows)], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = `policy-${policyIndex}-status.csv`; a.click(); URL.revokeObjectURL(url);
  };
  // KPIs and filters stay in view; the people table scrolls under its sticky header.
  return (
    <Fill mode="max" className="space-y-4 pt-1">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Kpi label="People" value={String(t.people)} sub="resolve to this policy" />
        <Kpi label="Desktop fetched config" value={d.deliveryAvailable ? `${t.desktopFetched} of ${t.people}` : '—'} sub={d.deliveryAvailable ? `${t.desktopFetches} fetches in range` : 'audit log unavailable'} />
        <Kpi label="Claude Code fetched settings" value={d.deliveryAvailable ? `${t.codeFetched} of ${t.people}` : '—'} sub={d.deliveryAvailable ? `${t.codeFetches} fetches in range` : 'audit log unavailable'} />
        <Kpi label="Behind newest version" value={d.versionsAvailable ? String(t.behind) : '—'} sub={d.versionsAvailable ? 'compared with the newest seen' : 'telemetry unavailable'} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Seg<Filter> ariaLabel="Filter people" value={filter} onChange={setFilter} options={[{ id: 'all', label: 'All' }, { id: 'fetched', label: 'Fetched' }, { id: 'never', label: 'Never fetched' }, { id: 'behind', label: 'Behind' }, { id: 'denied', label: 'Denied' }]} />
        <input value={who} onChange={(e) => setWho(e.target.value)} placeholder="Find a person" aria-label="Find a person" className="ml-auto w-[240px] rounded-ctl border border-line bg-panel px-2.5 py-1.5 text-sm outline-none placeholder:text-fg-3" />
        <button type="button" onClick={download} className="inline-flex items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 py-1.5 text-sm text-fg hover:bg-panel-2"><Download size={13} aria-hidden /> Export CSV</button>
      </div>
      <Scroll x label="People on this policy" className="panel">
        <table className="tbl w-full">
          <thead><tr><th scope="col">Person</th><th scope="col">Desktop · last fetch</th><th scope="col">Claude Code · last fetch</th><th scope="col">Client versions</th><th scope="col" className="text-right">Denied</th><th scope="col"><span className="sr-only">Open person</span></th></tr></thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={6} className="py-4 text-fg-3">{d.people.length ? 'No one matches this filter.' : 'No one resolves to this policy.'}</td></tr>}
            {rows.map((r) => (
              <tr key={r.sub}>
                <td className="font-medium text-fg">{r.email ?? r.sub}{!r.enabled && <Badge sev="bad" className="ml-1.5">disabled</Badge>}</td>
                <td>{r.desktop.lastFetch ? <span title={r.desktop.lastFetch}>{ago(r.desktop.lastFetch)} <span className="text-fg-3">· {r.desktop.fetches}</span></span> : <span className="text-fg-3">never</span>}</td>
                <td>{r.code.lastFetch ? <span title={r.code.lastFetch}>{ago(r.code.lastFetch)} <span className="text-fg-3">· {r.code.fetches}</span></span> : <span className="text-fg-3">never</span>}</td>
                <td>{r.versions.length ? r.versions.map((v) => <span key={v.service} className="mr-2 inline-flex items-center gap-1"><span className="text-fg-2">{v.service} {v.version}</span>{v.behindNewestSeen && <Badge sev="info">behind</Badge>}</span>) : <span className="text-fg-3">no telemetry</span>}</td>
                <td className="text-right tabular-nums">{r.denied}</td>
                <td className="text-right"><Link to={keepRange(`/access/people/${encodeURIComponent(r.sub)}`, search)} className="text-accent whitespace-nowrap">Person →</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroll>
      <p className="shrink-0 text-xs text-fg-3">{d.note}</p>
    </Fill>
  );
}
