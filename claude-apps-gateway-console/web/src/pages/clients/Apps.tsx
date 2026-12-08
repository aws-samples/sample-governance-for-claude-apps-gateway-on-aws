// Apps & versions: which Claude apps people use, which versions, and whether
// they're getting their settings. One card per app, a "Versions in use" table (Intune discovered apps: app · version ·
// count) and a People table with one row of filters. Versions come from app telemetry only; people who don't export
// it are counted from their settings fetches. Colour: app identity (Desktop/Cowork indigo, Claude Code teal), a blue
// "older" tag for a version behind the newest seen, and red for denied settings fetches. Nothing else is coloured.
import { useMemo, type ReactNode } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import type { ColumnDef } from '@tanstack/react-table';
import { Download, Laptop, Users } from 'lucide-react';
import { compareVersions, useApi, useSigninFunnel, useUsageClients, useUsers, type ConfigResp, type UsageClientsUser, type UserRow } from '@/lib/api';
import { OUTDATED_TIP } from '@/lib/clients';
import { Panel, Badge, Empty, Rows, Skeleton, Mono, PersonCell, Pills, cn } from '@/components/ui';
import { Page } from '@/components/page';
import { DataTable } from '@/components/DataTable';
import { CappedNote } from '@/components/feedback';
import { keepRange } from '@/shell/nav';
import { rangeHours, useRange } from '@/lib/range';
import { ago, fmtDateTime, fmtInt } from '@/lib/format';
import { csvRow } from '@shared/csv';

const NO_TELEMETRY = 'Only apps that export telemetry through the gateway report a version.';
/** Telemetry service names that belong to the Claude Desktop app (Desktop reports its Cowork tab as `cowork`). */
const DESKTOP_SERVICE = /desktop|cowork/i;
const CODE_SERVICE = /code|cli/i;
const APP_COLOR = (service: string) => (DESKTOP_SERVICE.test(service) ? 'var(--prod-cowork)' : CODE_SERVICE.test(service) ? 'var(--prod-code)' : 'var(--prod-console)');
const appLabel = (service: string) => (DESKTOP_SERVICE.test(service) ? 'Cowork' : CODE_SERVICE.test(service) ? 'Claude Code' : service);
const CODE_IN_COWORK = 'claude-code@cowork';

const FILTERS = ['all', 'upgrade', 'settings', 'never', 'suspended'] as const;
type Filter = (typeof FILTERS)[number];
const FILTER_LABEL: Record<Filter, string> = { all: 'All', upgrade: 'Needs upgrade', settings: 'Not getting settings', never: 'Never signed in', suspended: 'Suspended' };
const isFilter = (s: string | null): s is Filter => (FILTERS as readonly string[]).includes(s ?? '');

/** A person's newest version of one app in the range (older versions they also ran are kept for "was …"). */
interface PersonApp { service: string; version: string | null; older: string[]; claudeCodeVersion: string | null; os: string | null; osVersion: string | null; sessions: number; lastSeen: string | null }
/** One table row: a person and one of their apps, or a person with no telemetry at all (app null). */
interface Row { user: UserRow; app: PersonApp | null; key: string }
interface VersionRow { key: string; service: string; label: string; version: string; peopleNow: number; alsoEarlier: number; sessions: number; lastSeen: string | null; newest: boolean }

const cmp = (a: string | null, b: string | null) => (a && b ? compareVersions(a, b) : a ? 1 : b ? -1 : 0);

/** Fold a telemetry user's client rows into one entry per app, keeping their newest version. */
function personApps(u: UsageClientsUser): PersonApp[] {
  const by = new Map<string, PersonApp>();
  for (const c of u.clients) {
    if (!c.service) continue;
    const cur = by.get(c.service);
    if (!cur) { by.set(c.service, { service: c.service, version: c.version, older: [], claudeCodeVersion: c.claudeCodeVersion, os: c.os, osVersion: c.osVersion, sessions: c.sessions, lastSeen: c.lastSeen }); continue; }
    cur.sessions += c.sessions;
    if ((c.lastSeen ?? '') > (cur.lastSeen ?? '')) cur.lastSeen = c.lastSeen;
    if (cmp(c.version, cur.version) > 0) { if (cur.version) cur.older.push(cur.version); cur.version = c.version; cur.claudeCodeVersion = c.claudeCodeVersion ?? cur.claudeCodeVersion; cur.os = c.os ?? cur.os; cur.osVersion = c.osVersion ?? cur.osVersion; }
    else if (c.version && c.version !== cur.version && !cur.older.includes(c.version)) cur.older.push(c.version);
  }
  return [...by.values()];
}
const isOlder = (a: PersonApp, newest: Record<string, string>) => !!(a.version && newest[a.service] && compareVersions(a.version, newest[a.service]) < 0);
const dash = <span className="text-fg-3">—</span>;
const Dot = ({ service, muted }: { service: string; muted?: boolean }) => <i className="inline-block h-2.5 w-2.5 shrink-0 rounded-[3px]" style={{ background: muted ? 'var(--prod-telemetry)' : APP_COLOR(service) }} aria-hidden />;

export function Apps() {
  const { search } = useLocation();
  const [sp, setSp] = useSearchParams();
  const { range } = useRange();
  // Telemetry lastSeen has slice resolution (≈ hour for ≤24h ranges, ≈ day beyond), so show it at that precision.
  const dayRes = rangeHours(range) > 24;
  const approx = (iso: string | null) => (!iso ? '—' : dayRes ? iso.slice(5, 10) : `${iso.slice(5, 10)} ${iso.slice(11, 13)}:00`);
  const filter: Filter = isFilter(sp.get('show')) ? (sp.get('show') as Filter) : sp.get('show') === 'outdated' ? 'upgrade' : 'all';
  const pickedVersion = sp.get('version'); // "service:version" from a click in Versions in use
  const uc = useUsageClients();
  const us = useUsers();
  const fl = useSigninFunnel();
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: 300_000 });

  const newest = useMemo(() => uc.data?.newestVersions ?? {}, [uc.data]);
  const telemetryBySub = useMemo(() => new Map((uc.data?.users ?? []).filter((u) => u.sub).map((u) => [u.sub!, personApps(u)])), [uc.data]);
  const users = useMemo(() => us.data?.users ?? [], [us.data]);
  const policies = c.data?.policies ?? [];
  const desktopPolicy = (u: UserRow) => u.policyIndex != null && policies[u.policyIndex]?.effective.desktop != null;
  const suspended = (u: UserRow) => !u.enabled || u.offboarding?.state === 'suspended';
  const fetched = (u: UserRow) => (u.activity?.bootstraps ?? 0) + (u.activity?.managed ?? 0) > 0;

  // One row per person and app; people without telemetry get a single row.
  const rows = useMemo<Row[]>(() => users.flatMap((u): Row[] => {
    const apps = telemetryBySub.get(u.sub) ?? [];
    return apps.length ? apps.map((a) => ({ user: u, app: a, key: `${u.sub}:${a.service}` })) : [{ user: u, app: null, key: u.sub }];
  }), [users, telemetryBySub]);
  const matches = (r: Row, f: Filter) => f === 'all' ? true
    : f === 'upgrade' ? !!r.app && isOlder(r.app, newest)
    : f === 'settings' ? !r.user.neverSignedIn && !suspended(r.user) && desktopPolicy(r.user) && !fetched(r.user)
    : f === 'never' ? r.user.neverSignedIn
    : suspended(r.user);
  const counts = Object.fromEntries(FILTERS.map((f) => [f, new Set(rows.filter((r) => matches(r, f)).map((r) => r.user.sub)).size])) as Record<Filter, number>;
  const shown = useMemo(() => rows.filter((r) => matches(r, filter) && (!pickedVersion || (r.app && `${r.app.service}:${r.app.version}` === pickedVersion))), [rows, filter, pickedVersion]); // eslint-disable-line react-hooks/exhaustive-deps

  // Versions in use: per app version, how many people's newest it is; "also earlier" = ran it, then something newer.
  const versions = useMemo<VersionRow[]>(() => {
    const by = new Map<string, VersionRow>();
    const add = (service: string, label: string, version: string, a: Pick<PersonApp, 'sessions' | 'lastSeen'>, now: boolean) => {
      const key = `${service}:${version}`;
      const v = by.get(key) ?? { key, service, label, version, peopleNow: 0, alsoEarlier: 0, sessions: 0, lastSeen: null, newest: false };
      if (now) { v.peopleNow++; v.sessions += a.sessions; if ((a.lastSeen ?? '') > (v.lastSeen ?? '')) v.lastSeen = a.lastSeen; } else v.alsoEarlier++;
      by.set(key, v);
    };
    for (const apps of telemetryBySub.values()) for (const a of apps) {
      if (a.version) add(a.service, appLabel(a.service), a.version, a, true);
      for (const o of a.older) add(a.service, appLabel(a.service), o, a, false);
      if (a.claudeCodeVersion && DESKTOP_SERVICE.test(a.service)) add(CODE_IN_COWORK, 'Claude Code (in Cowork)', a.claudeCodeVersion, a, true);
    }
    const out = [...by.values()];
    for (const service of new Set(out.map((v) => v.service))) {
      const top = out.filter((v) => v.service === service).sort((a, b) => compareVersions(b.version, a.version))[0];
      if (top) top.newest = true;
    }
    // Desktop/Cowork first, then Claude Code, then the embedded one; newest version first within each.
    const order = (s: string) => (s === CODE_IN_COWORK ? 2 : DESKTOP_SERVICE.test(s) ? 0 : 1);
    return out.sort((a, b) => order(a.service) - order(b.service) || a.label.localeCompare(b.label) || compareVersions(b.version, a.version));
  }, [telemetryBySub]);

  // Cards.
  const desktopPeople = [...telemetryBySub.entries()].filter(([, apps]) => apps.some((a) => DESKTOP_SERVICE.test(a.service)));
  const desktopVersions = new Map<string, number>();
  for (const [, apps] of desktopPeople) { const v = apps.find((a) => DESKTOP_SERVICE.test(a.service))?.version ?? 'unknown'; desktopVersions.set(v, (desktopVersions.get(v) ?? 0) + 1); }
  const desktopSorted = [...desktopVersions.entries()].sort((a, b) => compareVersions(b[0], a[0]));
  const cliPeople = [...telemetryBySub.values()].filter((apps) => apps.some((a) => CODE_SERVICE.test(a.service))).length;
  const cliVersions = new Set([...telemetryBySub.values()].flatMap((apps) => apps.filter((a) => CODE_SERVICE.test(a.service) && a.version).map((a) => a.version!)));
  const embedded = versions.filter((v) => v.service === CODE_IN_COWORK);
  const served = fl.data?.steps.find((s) => s.step === 'desktop_bootstrap.serve')?.n;
  const denied = fl.data?.bootstrapDenied ?? 0;
  const managedFetches = users.reduce((a, u) => a + (u.activity?.managed ?? 0), 0);
  const optedIn = policies.filter((p) => p.effective.desktop != null).length;
  const withTelemetry = users.filter((u) => telemetryBySub.has(u.sub)).length;
  const fetchOnly = users.filter((u) => !telemetryBySub.has(u.sub) && fetched(u)).length;
  const never = users.filter((u) => u.neverSignedIn).length;
  const quiet = users.length - withTelemetry - fetchOnly - never;

  const telemetryDown = !!uc.error || !!uc.data?.error;
  const ready = (!!uc.data || !!uc.error) && (!!us.data || !!us.error);
  const setFilter = (f: Filter) => { const n = new URLSearchParams(sp); if (f === 'all') n.delete('show'); else n.set('show', f); n.delete('page'); setSp(n, { replace: true }); };
  const pickVersion = (key: string) => { const n = new URLSearchParams(sp); if (pickedVersion === key) n.delete('version'); else n.set('version', key); n.delete('page'); setSp(n, { replace: true }); };
  const personHref = (r: Row) => keepRange(`/access/people/${r.user.sub}`, search);
  const exportCsv = () => {
    const lines = [csvRow(['email', 'account', 'app', 'version', 'older_versions', 'claude_code', 'os', 'settings_fetches', 'last_gateway_request'])];
    for (const r of shown) lines.push(csvRow([r.user.email, suspended(r.user) ? 'suspended' : r.user.neverSignedIn ? 'invited' : 'active', r.app ? appLabel(r.app.service) : '', r.app?.version, r.app?.older.join(' '), r.app?.claudeCodeVersion, r.app?.os ? `${r.app.os} ${r.app.osVersion ?? ''}`.trim() : '', (r.user.activity?.bootstraps ?? 0) + (r.user.activity?.managed ?? 0), r.user.activity?.lastSeen]));
    const b = new Blob([lines.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = `gateway-apps-${filter}-${new Date().toISOString().slice(0, 19)}.csv`; a.click();
  };

  const cols = useMemo<ColumnDef<Row, unknown>[]>(() => [
    { id: 'user', header: 'Person', accessorFn: (r) => r.user.email ?? r.user.sub, cell: ({ row: { original: r } }) => (
      <span className="inline-flex items-center gap-2"><Link to={personHref(r)} className="hover:text-accent"><PersonCell email={r.user.email} sub={r.user.sub} /></Link>{suspended(r.user) && <Badge sev="off">Suspended</Badge>}{r.user.neverSignedIn && <Badge sev="off">Invited</Badge>}</span>) },
    { id: 'app', header: 'App', accessorFn: (r) => (r.app ? appLabel(r.app.service) : undefined), sortUndefined: 'last', cell: ({ row: { original: r } }) => r.app ? <span className="inline-flex items-center gap-1.5 text-sm"><Dot service={r.app.service} />{appLabel(r.app.service)}</span> : dash },
    { id: 'version', header: 'Version', accessorFn: (r) => r.app?.version ?? undefined, sortUndefined: 'last', cell: ({ row: { original: r } }) => r.app?.version ? (
      <span className="inline-flex flex-wrap items-center gap-1.5"><Mono>{r.app.version}</Mono>{isOlder(r.app, newest) && <span title={OUTDATED_TIP}><Badge sev="info">older</Badge></span>}{r.app.older.length > 0 && <span className="text-xs text-fg-3">was {r.app.older.join(', ')}</span>}</span>) : dash },
    { id: 'code', header: 'Claude Code', accessorFn: (r) => r.app?.claudeCodeVersion ?? undefined, sortUndefined: 'last', cell: ({ row: { original: r } }) => r.app?.claudeCodeVersion ? <Mono>{r.app.claudeCodeVersion}</Mono> : dash },
    { id: 'os', header: 'OS', accessorFn: (r) => (r.app?.os ? `${r.app.os} ${r.app.osVersion ?? ''}`.trim() : undefined), sortUndefined: 'last', cell: ({ row: { original: r } }) => r.app?.os ? <span className="text-sm text-fg-2">{r.app.os === 'darwin' ? 'macOS' : r.app.os}{r.app.osVersion ? ` ${r.app.osVersion}` : ''}</span> : dash },
    { id: 'fetches', header: () => <span className="block text-right" title="Desktop /user/bootstrap + Claude Code /managed/settings fetches in the range">Settings fetches</span>, accessorFn: (r) => (r.user.activity?.bootstraps ?? 0) + (r.user.activity?.managed ?? 0), cell: ({ row: { original: r } }) => <span className="block text-right tabular-nums">{fmtInt((r.user.activity?.bootstraps ?? 0) + (r.user.activity?.managed ?? 0))}</span> },
    { id: 'lastSeen', header: 'Last gateway request', accessorFn: (r) => r.user.activity?.lastSeen ?? undefined, sortUndefined: 'last', cell: ({ row: { original: r } }) => r.user.activity?.lastSeen ? <span className="text-sm text-fg-2" title={fmtDateTime(r.user.activity.lastSeen)}>{ago(r.user.activity.lastSeen)}</span> : dash },
  ], [newest, search, policies]); // eslint-disable-line react-hooks/exhaustive-deps

  const stat = (v: ReactNode, label: string, cls?: string) => <div className="min-w-0"><div className={cn('text-md font-semibold tabular-nums', cls)}>{v}</div><div className="text-xs text-fg-3">{label}</div></div>;
  const sk = <Skeleton h={12} w={60} />;
  const pickedLabel = pickedVersion ? versions.find((v) => v.key === pickedVersion) : undefined;

  return (
    <Page>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-[1.25fr_1fr_1fr] items-stretch">
        <Panel title={<span className="inline-flex items-center gap-2"><Dot service="cowork" />Claude Desktop</span>} subtitle="Chat and Cowork" right={<Link to={keepRange('/clients/rollout', search)} className="text-sm text-accent">Settings → Rollout</Link>}>
          {!ready ? <Rows n={3} /> : (<>
            <div className="flex items-baseline gap-2"><span className="text-3xl font-semibold tabular-nums">{fmtInt(desktopPeople.length)}</span><span className="text-sm text-fg-2">{desktopPeople.length === 1 ? 'person' : 'people'}{desktopSorted.length ? ` · on ${desktopSorted.length} version${desktopSorted.length === 1 ? '' : 's'} now` : ''}</span></div>
            {desktopPeople.length > 0 && (<>
              <div className="mt-2.5 flex h-2.5 overflow-hidden rounded-full bg-panel-2" aria-hidden>{desktopSorted.map(([v, n], i) => <span key={v} className="block h-full" style={{ width: `${(100 * n) / desktopPeople.length}%`, background: i === 0 ? 'var(--prod-cowork)' : 'var(--prod-telemetry)' }} />)}</div>
              <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-2">{desktopSorted.map(([v, n], i) => <span key={v} className="inline-flex items-center gap-1.5"><i className="h-2.5 w-2.5 rounded-sm" style={{ background: i === 0 ? 'var(--prod-cowork)' : 'var(--prod-telemetry)' }} aria-hidden /><Mono>{v}</Mono> · {n} {n === 1 ? 'person' : 'people'}{i === 0 ? ' (newest seen)' : ''}</span>)}</div>
            </>)}
            {desktopPeople.length === 0 && <p className="mt-1 text-sm text-fg-3">{telemetryDown ? 'App telemetry unavailable.' : NO_TELEMETRY}</p>}
            <div className="mt-3 grid grid-cols-3 gap-2 border-t border-line pt-3">
              {stat(fl.data ? fmtInt(served ?? 0) : fl.error ? '—' : sk, 'settings fetches')}
              {stat(fl.data ? fmtInt(denied) : fl.error ? '—' : sk, 'fetches denied', denied > 0 ? 'text-bad' : undefined)}
              {stat(c.data ? `${optedIn} of ${policies.length}` : c.error ? '—' : sk, optedIn === 1 && policies.length === 1 ? 'policy gives Desktop settings' : 'policies give Desktop settings')}
            </div>
          </>)}
        </Panel>
        <Panel title={<span className="inline-flex items-center gap-2"><Dot service="claude-code" />Claude Code</span>} subtitle="CLI and inside Cowork">
          {!ready ? <Rows n={3} /> : (<>
            <div className="flex items-baseline gap-2"><span className="text-3xl font-semibold tabular-nums">{fmtInt(cliPeople)}</span><span className="text-sm text-fg-2">{cliPeople === 1 ? 'person' : 'people'} on the CLI</span></div>
            <p className="mt-2 text-sm text-fg-2">{embedded.length ? <>Inside Cowork: {embedded.map((v, i) => <span key={v.key}>{i ? ' · ' : ''}<Mono>{v.version}</Mono> · {v.peopleNow} {v.peopleNow === 1 ? 'person' : 'people'}</span>)}</> : <span className="text-fg-3">Not seen inside Cowork in this range.</span>}</p>
            <div className="mt-3 grid grid-cols-2 gap-2 border-t border-line pt-3">
              {stat(us.data ? fmtInt(managedFetches) : us.error ? '—' : sk, 'settings fetches')}
              {stat(cliVersions.size ? fmtInt(cliVersions.size) : '—', cliVersions.size === 1 ? 'CLI version' : 'CLI versions')}
            </div>
            {!cliPeople && <p className="mt-2 text-xs text-fg-3">The CLI refuses public gateway addresses; it needs a private one.</p>}
          </>)}
        </Panel>
        <Panel title="Who's connected" subtitle={us.data ? `of ${users.length} people in the directory` : 'of the people in the directory'}>
          {!ready ? <Rows n={3} /> : us.error ? <Empty title="Directory unavailable" /> : (<>
            <dl className="divide-y divide-line text-sm">
              {[['Report app versions (telemetry)', withTelemetry], ['Fetched settings, no telemetry', fetchOnly], ...(quiet > 0 ? [['Signed in, no app activity', quiet] as const] : []), ['Invited, never signed in', never]].map(([k, v]) => (
                <div key={k} className="flex items-baseline justify-between gap-3 py-1.5"><dt className="text-fg-2">{k}</dt><dd className="font-semibold tabular-nums">{fmtInt(v as number)}</dd></div>
              ))}
            </dl>
            <p className="mt-2 text-xs text-fg-3">Versions come only from app telemetry; people who don't export it are counted from settings fetches.</p>
          </>)}
        </Panel>
      </div>

      <Panel icon={Laptop} title="Versions in use" subtitle="Click a version to show its people below" source="Client telemetry (service.version · instrumentation version)" queries={uc.data?.queries} note={uc.data?.note}>
        {!ready ? <Rows n={3} /> : telemetryDown ? <Empty title="App telemetry unavailable" detail="CloudWatch telemetry could not be read." /> : !versions.length ? <Empty title="No app telemetry in this range" detail={NO_TELEMETRY} /> : (
          <table className="tbl"><colgroup><col /><col className="w-40" /><col className="w-28" /><col className="w-36" /><col className="w-24" /><col className="w-40" /><col className="w-32" /></colgroup>
            <thead><tr><th scope="col">App</th><th scope="col">Version</th><th scope="col" className="text-right">People now</th><th scope="col" className="text-right"><span title="Ran this version in the range, then something newer">Also seen earlier</span></th><th scope="col" className="text-right">Sessions</th><th scope="col">{dayRes ? 'Last seen (≈ day)' : 'Last seen (≈ hour)'}</th><th scope="col"><span className="sr-only">Note</span></th></tr></thead>
            <tbody>{versions.map((v) => {
              const on = pickedVersion === v.key;
              return (
                <tr key={v.key} aria-selected={on} onClick={() => pickVersion(v.key)} className={cn('cursor-pointer hover:bg-panel-2/50', on && 'bg-accent-soft/60 shadow-[inset_3px_0_0_var(--accent)]')}>
                  <td><span className="inline-flex items-center gap-2"><Dot service={v.service === CODE_IN_COWORK ? 'claude-code' : v.service} muted={!v.newest && v.service !== CODE_IN_COWORK} />{v.label}</span></td>
                  <td><Mono>{v.version}</Mono></td>
                  <td className="text-right tabular-nums">{fmtInt(v.peopleNow)}</td>
                  <td className="text-right tabular-nums">{v.alsoEarlier ? fmtInt(v.alsoEarlier) : dash}</td>
                  <td className="text-right tabular-nums">{v.peopleNow ? fmtInt(v.sessions) : dash}</td>
                  <td className="text-fg-2">{v.peopleNow ? approx(v.lastSeen) : '—'}</td>
                  <td className="text-xs text-fg-3">{v.newest && v.service !== CODE_IN_COWORK ? 'newest seen' : !v.newest && v.peopleNow === 0 ? 'upgraded since' : ''}</td>
                </tr>
              );
            })}</tbody>
          </table>
        )}
      </Panel>

      <Panel icon={Users} title="People" subtitle="One row per person and app · newest version in the range" source="Client telemetry · directory · audit log">
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <Pills ariaLabel="Show people" value={filter} onChange={setFilter} options={FILTERS.map((f) => ({ id: f, label: FILTER_LABEL[f], count: ready ? counts[f] : undefined }))} />
          {pickedLabel && <button type="button" onClick={() => pickVersion(pickedLabel.key)} className="inline-flex items-center gap-1.5 rounded-full border border-line bg-panel px-2.5 py-1 text-sm text-fg-2 hover:text-fg">{pickedLabel.label} <Mono>{pickedLabel.version}</Mono><span aria-hidden>×</span><span className="sr-only">Clear version filter</span></button>}
          <button type="button" onClick={exportCsv} disabled={!shown.length} className="ml-auto inline-flex items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 py-1.5 text-sm text-fg hover:bg-panel-2 disabled:opacity-50"><Download size={12} aria-hidden /> Export CSV</button>
        </div>
        <CappedNote capped={uc.data?.telemetryCapped} />
        {!ready ? <Rows n={4} /> : us.error ? <Empty title="Directory unavailable" detail="The Admin Center couldn't read the Cognito user pool." /> : (
          <DataTable<Row> id="apps-people" urlState="" columnChooser data={shown} columns={cols} rowHref={personHref} defaultSort={{ id: 'lastSeen', desc: true }}
            searchable="Search email or version…" searchFn={(r, s) => (r.user.email ?? '').toLowerCase().includes(s) || (r.app?.version ?? '').includes(s) || (r.app?.claudeCodeVersion ?? '').includes(s)}
            empty={<Empty title={filter === 'all' && !pickedVersion ? 'Nobody in the directory' : 'Nobody matches'} action={filter !== 'all' || pickedVersion ? <button type="button" className="text-accent" onClick={() => { setSp(new URLSearchParams([...sp].filter(([k]) => k !== 'show' && k !== 'version')), { replace: true }); }}>Show all</button> : undefined} />} />
        )}
      </Panel>
    </Page>
  );
}
