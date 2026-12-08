import { useEffect, useMemo, useState } from 'react';
import { resendInvite, useOnboarding } from '@/lib/onboarding';
import { draftErrorMessage } from '@/lib/drafts';
import { ConsoleAccess, ConsoleRoleBadge } from '@/components/people/ConsoleAccess';
import { SetCapSheet } from '@/components/people/SetCapSheet';
import { BulkGroupSheet, RemoveMemberSheet } from '@/components/groups/GroupSheets';
import { useGroups } from '@/lib/groups';
import { useQuotas } from '@/lib/api';
import { useIsAdmin } from '@/lib/access';
import { PeopleActions } from '@/components/people/PeopleActions';
import { accessOf, REASON_LABEL, STEP_LABEL, type HistoryEntry, type OffboardRecord } from '@/lib/offboarding';
import { ACCESS_LABEL, cantSignIn, type Access } from '@shared/access';
import { usd } from '@/lib/caps';
import { Link, useLocation, useParams } from 'react-router-dom';
import { Activity, AlertTriangle, BarChart3, Gauge, Laptop, ListChecks, ShieldCheck, UserRound } from 'lucide-react';
import { useApi, useUserDetail, useUsageUser, useUsageClients, useUsers, usePersonRequests, type ApiError, type ConfigResp, type UserDetailResp, type EffectiveSpendRow, type UsageClientsUser, type PersonRequest } from '@/lib/api';
import { Badge, Rows, Empty, KV, Mono, Skeleton, UtilBar, Unavailable, UserStatusPill, Avatar, cn } from '@/components/ui';
import { Page } from '@/components/page';
import { DetailLayout, DetailSection, Stat, SubHead, useHashScroll } from '@/components/detail';
import { EventList } from '@/components/EventList';
import { StackedBars, zeroFill } from '@/components/charts';
import { PolicyCard, policyTitle } from '@/components/policy';
import { modelColor } from '@/lib/colors';
import { isOutdated, OUTDATED_TIP } from '@/lib/clients';
import { useRange, rangeHours } from '@/lib/range';
import { keepRange, useBackTo } from '@/shell/nav';
import { ago, fmtDateTime, fmtMs, fmtPct, fmtUsd, fmtInt, fmtCompact } from '@/lib/format';
import { errorText } from '@/components/feedback';
import { NeedsSetting, WaitingNote } from '@/components/insights/NeedsSetting';
import { clientLabel, sourceLabel, usePersonActivity, usePersonSessions, useInsightStatus, insightReadiness, type ClientRow } from '@/lib/insights';

const SECTIONS = [
  { id: 'overview', label: 'Overview' }, { id: 'activity', label: 'Activity' }, { id: 'sessions', label: 'Sessions & tools' }, { id: 'performance', label: 'Performance' }, { id: 'usage', label: 'Usage & spend' },
  { id: 'devices', label: 'Devices & clients' }, { id: 'policy', label: 'Policy' },
];
/** A person's activity, usage and devices are for the admin; viewers see who they are, their
 *  spend caps (as on Spend limits) and their policy. The API doesn't read the rest for a viewer. */
const VIEWER_SECTIONS = [{ id: 'overview', label: 'Overview' }, { id: 'usage', label: 'Spend caps' }, { id: 'policy', label: 'Policy' }];
const ADMIN_ONLY_NOTE = 'Activity, usage and devices are visible to the admin only.';
const PERIODS = ['daily', 'weekly', 'monthly'] as const;

const Dot = ({ id }: { id: string }) => <span className="inline-block h-2 w-2 rounded-full mr-1.5 align-middle shrink-0" style={{ background: modelColor(id) }} aria-hidden />;

function CostOverTime({ sub }: { sub: string }) {
  const tl = useUsageUser(sub);
  const { rows, models } = useMemo(() => {
    const series = tl.data?.timeline ?? [];
    const models = series.map((s) => s.model);
    const byT = new Map<string, Record<string, number | string>>();
    for (const s of series) for (const p of s.points) {
      const row = byT.get(p.t) ?? { t: p.t };
      row[s.model] = p.v;
      byT.set(p.t, row);
    }
    return { rows: zeroFill([...byT.values()] as Array<{ t: string } & Record<string, number | string>>, models), models };
  }, [tl.data]);
  if (tl.error) return <Empty title="Cost over time unavailable" />;
  if (!tl.data) return <Skeleton h={160} />;
  if (rows.length === 0) return <Empty title="No cost datapoints in this range" />;
  return <StackedBars data={rows} keys={models} height={160} format={(v) => fmtUsd(v)} step={tl.data.step ?? 3600} colorFor={(k) => modelColor(k)} />;
}

/** Groups row: badges; policy groups can be added or removed here (console groups are a People setting). */
function PersonGroups({ user }: { user: UserDetailResp['user'] }) {
  const g = useGroups();
  const users = useUsers();
  const [sheet, setSheet] = useState<null | { kind: 'add' } | { kind: 'remove'; group: string }>(null);
  const policyGroups = (g.data?.groups ?? []).map((x) => x.name);
  const writable = !!g.data?.writable && !g.data.managedElsewhere;
  const row = users.data?.users.find((x) => x.sub === user.sub);
  return (
    <span className="flex flex-wrap items-center gap-1">
      {user.groups.length ? user.groups.map((x) => (
        <Badge key={x} sev="info">{x}{writable && policyGroups.includes(x) && <button type="button" className="ml-1 text-fg-3 hover:text-fg" aria-label={`Remove from ${x}`} onClick={() => setSheet({ kind: 'remove', group: x })}>×</button>}</Badge>
      )) : <span className="text-fg-3">none</span>}
      {writable && row && policyGroups.some((x) => !user.groups.includes(x)) && <button type="button" className="text-sm text-accent" onClick={() => setSheet({ kind: 'add' })}>Add to group…</button>}
      {row && sheet?.kind === 'add' && <BulkGroupSheet open onClose={() => setSheet(null)} mode="add" chosen={[row]} groups={policyGroups.filter((x) => !user.groups.includes(x))} people={users.data?.users ?? []} />}
      {row && sheet?.kind === 'remove' && <RemoveMemberSheet open onClose={() => setSheet(null)} group={sheet.group} member={{ username: row.username, email: row.email }} people={users.data?.users ?? []} />}
    </span>
  );
}

function PersonCapSheet({ sub, onClose }: { sub: string; onClose: () => void }) {
  const g = useGroups(); const users = useUsers(); const quotas = useQuotas();
  return <SetCapSheet open onClose={onClose} initial={{ scope: 'user', users: [sub] }} lockScope groups={(g.data?.groups ?? []).map((x) => x.name)} people={users.data?.users ?? []} limits={quotas.data?.limits ?? null} groupLimitMode={g.data?.groupLimitMode} />;
}

/** Daily / weekly / monthly caps as one 3-row table. */
function SpendCaps({ spend, user }: { spend: UserDetailResp['spend']; user: UserDetailResp['user'] }) {
  const { search } = useLocation();
  const admin = useIsAdmin();
  const ob = useOnboarding();
  const [editing, setEditing] = useState(false);
  if ('unavailable' in spend) {
    return <Unavailable title="Spend caps" reason={spend.unavailable.reason} message={spend.unavailable.message} action={<Link to={keepRange('/spend/limits', search)} className="text-accent">Spend limits →</Link>} />;
  }
  const capLabel = (src: EffectiveSpendRow['capSource']) => (src?.type === 'rbac_group' ? 'group cap' : src?.type === 'organization' ? 'org cap' : src ? 'their own cap' : '—');
  const monthly = spend.rows.find((r) => r.period === 'monthly');
  // People with no spend yet have no /effective row; their own cap (if any) comes from the People list data.
  const cap = monthly?.capUsd ?? user.spend?.cap ?? null;
  const a = accessOf(user);
  // Can't sign in: the cap belongs to offboarding (Restore or Finish suspending in Actions), so there's nothing to edit here.
  const canEdit = admin && !!ob.data?.writable && !!ob.data?.capsEnforced && !cantSignIn(a);
  return (
    <>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
        <span className="text-fg-2">Monthly cap</span>
        <span className="font-medium tabular-nums text-fg">{cap == null ? 'none' : usd(cap)}</span>
        {cantSignIn(a) && <span className="text-xs text-fg-3">{a === 'suspended' ? 'Set by the suspension; Restore access puts their earlier cap back.' : 'Finish suspending (Actions) sets it to $0.'}</span>}
        {canEdit && <button type="button" className="text-accent" onClick={() => setEditing(true)}>{cap == null ? 'Set a cap' : 'Change'}</button>}
      </div>
      {editing && <PersonCapSheet sub={user.sub} onClose={() => setEditing(false)} />}
      <table className="tbl">
        {/* Where the cap comes from rides under the period, so the table fits a 360 px card. */}
        <thead><tr><th scope="col">Period · source</th><th scope="col" className="text-right">Spend</th><th scope="col" className="text-right">Cap</th><th scope="col">Utilization</th></tr></thead>
        <tbody>{PERIODS.map((period) => {
          const row = spend.rows.find((r) => r.period === period);
          return (
            <tr key={period}>
              <td><span className="capitalize">{period}</span><span className="block text-xs text-fg-3">{capLabel(row?.capSource ?? null)}</span></td>
              <td className="text-right tabular-nums">{row ? fmtUsd(row.spendUsd) : '—'}</td>
              <td className="text-right tabular-nums">{row?.capUsd != null ? fmtUsd(row.capUsd) : <span className="text-fg-3">unlimited</span>}</td>
              <td>{row?.capUsd === 0 ? <span className="text-fg-2" title="The cap is $0, so every request is refused">{a === 'suspended' ? 'blocked · suspended' : 'blocked'}</span>
                : row?.capUsd != null ? <UtilBar value={row.utilization} label={`${period} cap utilization`} width="w-16" /> : <span className="text-fg-3">—</span>}</td>
            </tr>
          );
        })}</tbody>
      </table>
      {spend.meter.unknownRateModels.length > 0 && (
        <div className="mt-2 flex items-center gap-1.5 text-warn text-sm"><AlertTriangle size={12} aria-hidden /><span>Not priced exactly by the meter: <span className="font-mono">{spend.meter.unknownRateModels.join(', ')}</span> (default tier); see <Link to={keepRange('/spend/limits', search)} className="text-accent">Spend limits</Link>.</span></div>
      )}
    </>
  );
}

/** Devices & clients seen in telemetry for this person; columns with no value for any device are left out. */
function Devices({ user, newest }: { user: UsageClientsUser | undefined; newest: Record<string, string> }) {
  const { range } = useRange();
  const dayRes = rangeHours(range) > 24;
  if (!user || user.clients.length === 0) return <Empty title="No client telemetry in this range" detail="Only clients that export telemetry through the gateway appear here." />;
  const cs = user.clients;
  const has = { cc: cs.some((c) => c.claudeCodeVersion), os: cs.some((c) => c.os), arch: cs.some((c) => c.arch), term: cs.some((c) => c.terminalTypes.length) };
  return (
    <div className="overflow-x-auto rounded-ctl border border-line">
      <table className="tbl">
        <thead><tr><th scope="col">Client</th><th scope="col">App version</th>{has.cc && <th scope="col">Claude Code</th>}{has.os && <th scope="col">OS</th>}{has.arch && <th scope="col">Arch</th>}{has.term && <th scope="col">Terminal</th>}<th scope="col" className="text-right">Sessions</th><th scope="col">{dayRes ? 'Last active (≈ day)' : 'Last active (≈ hour)'}</th></tr></thead>
        <tbody>
          {cs.map((c, i) => (
            <tr key={i}>
              <td className="font-medium text-sm">{c.service ?? '—'}</td>
              <td><span className="inline-flex items-center gap-1.5"><Mono>{c.version ?? '—'}</Mono>{isOutdated(c, newest) && <span title={OUTDATED_TIP}><Badge sev="info">outdated</Badge></span>}</span></td>
              {has.cc && <td>{c.claudeCodeVersion ? <Mono>{c.claudeCodeVersion}</Mono> : <span className="text-fg-3">—</span>}</td>}
              {has.os && <td className="text-sm text-fg-2">{c.os ? `${c.os}${c.osVersion ? ' ' + c.osVersion : ''}` : '—'}</td>}
              {has.arch && <td>{c.arch ? <Mono>{c.arch}</Mono> : <span className="text-fg-3">—</span>}</td>}
              {has.term && <td>{c.terminalTypes.length ? <div className="flex flex-wrap gap-1">{c.terminalTypes.map((t) => <Badge key={t} sev="off" mono>{t}</Badge>)}</div> : <span className="text-fg-3">—</span>}</td>}
              <td className="text-right tabular-nums">{fmtInt(c.sessions)}</td>
              <td className="text-fg-2 text-sm" title={c.lastSeen ? fmtDateTime(c.lastSeen) : undefined}>{ago(c.lastSeen)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* One person's model requests, newest first, 50 a page, with the tokens of each: every client
 * the gateway accepts, from the gateway's audit line joined to Bedrock's invocation record (api core/requests.ts). */
const TOKENS_WHY: Record<Exclude<PersonRequest['tokensState'], 'ok'>, { text: string; title: string }> = {
  pending: { text: 'arriving', title: 'Bedrock delivers the record of a call about 5 minutes after it.' },
  none: { text: 'no record', title: 'No Bedrock record: refused before it reached Bedrock, sent to another upstream, or invocation logging was off at the time.' },
  off: { text: '—', title: 'Tokens are not read here (see the note above the list).' },
};
const statusSev = (s: number | null) => (s == null ? 'off' : s >= 500 ? 'bad' : s >= 400 ? 'warn' : 'ok');
/** A request's cost: most cost fractions of a cent, so four decimals, and below that "<$0.0001" (exact in the title). */
const fmtCost = (v: number | null) => (v == null ? '—' : v === 0 ? '$0' : v < 0.0001 ? '<$0.0001' : fmtUsd(v, 4));
const pageBtn = 'inline-flex items-center h-7 px-2.5 rounded-ctl border border-line bg-panel text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
export function PersonRequests({ sub, search }: { sub: string; search: string }) {
  // Each older page is asked for with the `next` of the one before it; going back pops the stack.
  const [cursors, setCursors] = useState<string[]>([]);
  const { range } = useRange();
  useEffect(() => { setCursors([]); }, [range, sub]);
  const before = cursors.at(-1) ?? null;
  const r = usePersonRequests(sub, before);
  if (r.error) return <Unavailable title="Requests unavailable" message={errorText(r.error)} />;
  if (!r.data) return <Rows n={4} />;
  const { requests, next, tokens } = r.data;
  const num = 'text-right tabular-nums';
  return (
    <div className="space-y-2 min-w-0">
      {tokens.note && <p className="text-xs text-fg-3">{tokens.note}</p>}
      <NeedsSetting insight="clients" compact />
      {requests.length === 0 ? <div className="text-xs text-fg-3">{cursors.length ? 'No older requests in this range.' : 'No model requests in this range.'}</div> : (
        <div className="overflow-x-auto">
          <table className="tbl" aria-label="Requests, newest first">
            <thead><tr>
              <th scope="col" title="Opens the request's line in Logs">Time (UTC)</th><th scope="col">Model</th><th scope="col">Status</th><th scope="col" className="text-right">Duration</th>
              <th scope="col" className="text-right" title="Input and output tokens">In / out</th><th scope="col" className="text-right" title="Cache read and cache write tokens">Cache read / write</th>
              <th scope="col" className="text-right" title="Output tokens a second over the whole request">Output/s</th>
              <th scope="col" className="text-right" title="List price: gateway.yaml pricing.overrides, else the AWS Price List; cache writes at the 5-minute rate">Cost (est.)</th>
            </tr></thead>
            <tbody>{requests.map((x) => (
              <tr key={x.requestId ?? x.ts}>
                <td className="font-mono whitespace-nowrap">{x.requestId
                  ? <Link to={keepRange(`/activity/logs?request_id=${encodeURIComponent(x.requestId)}`, search)} className="text-accent" title={`${x.ts} · request ${x.requestId}`}>{fmtDateTime(x.ts).slice(5, 19)}</Link>
                  : <span title={x.ts}>{fmtDateTime(x.ts).slice(5, 19)}</span>}</td>
                <td className="whitespace-nowrap" title={x.profile ? `${x.profile}${x.inferenceRegion ? ` · ran in ${x.inferenceRegion}` : ''}` : undefined}>
                  <span className="font-mono">{x.model ? <><Dot id={x.model} />{x.model}</> : <span className="text-fg-3">—</span>}</span>
                  {x.client && <span className="block text-xs text-fg-3" title={[sourceLabel(x.client.source), x.client.sessionId && `session ${x.client.sessionId}`].filter(Boolean).join(' · ')}>{clientLabel(x.client.entrypoint)}{x.client.version ? ` ${x.client.version}` : ''}</span>}
                </td>
                <td><Badge sev={statusSev(x.status)} mono>{x.status ?? '—'}</Badge></td>
                <td className={num}>{fmtMs(x.ms)}{x.client?.ttftMs != null && <span className="block text-xs text-fg-3" title="Time to first token, as the client measured it">{fmtMs(x.client.ttftMs)} first</span>}</td>
                {x.tokens ? <>
                  <td className={`${num} whitespace-nowrap`}>{fmtInt(x.tokens.input)} / {fmtInt(x.tokens.output)}</td>
                  <td className={`${num} whitespace-nowrap`}>{fmtInt(x.tokens.cacheRead)} / {fmtInt(x.tokens.cacheWrite)}</td>
                </> : <td colSpan={2} className="text-right text-xs text-fg-3" title={TOKENS_WHY[x.tokensState as keyof typeof TOKENS_WHY]?.title}>{TOKENS_WHY[x.tokensState as keyof typeof TOKENS_WHY]?.text ?? '—'}</td>}
                <td className={num}>{x.outputPerSecond == null ? '—' : fmtInt(x.outputPerSecond)}</td>
                <td className={num} title={x.costUsd == null ? undefined : `$${x.costUsd}`}>{fmtCost(x.costUsd)}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      <div className="flex items-center gap-2">
        <button type="button" className={pageBtn} disabled={!cursors.length} onClick={() => setCursors((c) => c.slice(0, -1))}>Newer</button>
        <button type="button" className={pageBtn} disabled={!next} onClick={() => next && setCursors((c) => [...c, next])}>Older</button>
        <span className="text-xs text-fg-3">Page {cursors.length + 1}{r.isFetching ? ' · updating' : ''}</span>
      </div>
    </div>
  );
}

/* One person's Claude Code sessions, 25 a page, and the tools they used (client events). Both
 * come back aggregated by the API, so a heavy user's thousands of events are a page of rows here. */
const fmtSpan = (a: string | null, b: string | null) => { if (!a || !b) return '—'; const m = Math.round((Date.parse(b) - Date.parse(a)) / 60_000); return m < 1 ? '<1 min' : m < 90 ? `${m} min` : `${(m / 60).toFixed(1)} h`; };
function PersonSessions({ sub }: { sub: string }) {
  const st = useInsightStatus();
  const ready = insightReadiness(st.data, 'sessions').ready;
  const [cursors, setCursors] = useState<string[]>([]);
  const { range } = useRange();
  useEffect(() => { setCursors([]); }, [range, sub]);
  const before = cursors.at(-1) ?? null;
  const ss = usePersonSessions(sub, before, ready);
  const act = usePersonActivity(sub, ready);
  if (!st.data) return <Rows n={3} />;
  if (!ready) return <NeedsSetting insight="sessions" />;
  const num = 'text-right tabular-nums';
  return (
    <div className="space-y-4">
      <WaitingNote insight="sessions" />
      <div className="space-y-2 min-w-0">
        <SubHead>Sessions</SubHead>
        {ss.error ? <Unavailable title="Sessions unavailable" message={errorText(ss.error)} /> : !ss.data ? <Rows n={3} /> : ss.data.sessions.length === 0
          ? <div className="text-xs text-fg-3">{cursors.length ? 'No older sessions in this range.' : 'No Claude Code sessions in this range. Scripts and Desktop’s chat don’t report sessions.'}</div> : (
          <div className="overflow-x-auto">
            <table className="tbl" aria-label="Sessions, newest first">
              <thead><tr><th scope="col">Started (UTC)</th><th scope="col">Length</th><th scope="col">Client</th><th scope="col" className="text-right">Prompts</th><th scope="col" className="text-right">Requests</th>
                <th scope="col" className="text-right" title="Tool calls, and how many failed">Tools</th><th scope="col" className="text-right">Errors</th><th scope="col" className="text-right" title="Input / output tokens">Tokens</th><th scope="col" className="text-right" title="Claude Code's list-price estimate">Cost</th></tr></thead>
              <tbody>{ss.data.sessions.map((x) => (
                <tr key={x.sessionId} title={`Session ${x.sessionId}${x.models.length ? ` · ${x.models.join(', ')}` : ''}`}>
                  <td className="font-mono whitespace-nowrap">{x.start ? fmtDateTime(x.start).slice(5, 16) : '—'}</td>
                  <td className="whitespace-nowrap">{fmtSpan(x.start, x.end)}</td>
                  <td className="whitespace-nowrap">{clientLabel(x.entrypoint)}{x.version && <span className="text-fg-3"> {x.version}</span>}</td>
                  <td className={num}>{fmtInt(x.prompts)}</td><td className={num}>{fmtInt(x.requests)}</td>
                  <td className={num}>{fmtInt(x.tools)}{x.toolFailures > 0 && <span className="text-warn"> · {fmtInt(x.toolFailures)} failed</span>}</td>
                  <td className={num}>{x.errors ? <span className="text-bad">{fmtInt(x.errors)}</span> : '—'}</td>
                  <td className={cn(num, 'whitespace-nowrap')}>{fmtCompact(x.inputTokens + x.cacheReadTokens + x.cacheCreationTokens)} / {fmtCompact(x.outputTokens)}</td>
                  <td className={num}>{fmtUsd(x.costUsd)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        {ss.data && (cursors.length > 0 || ss.data.next) && (
          <div className="flex items-center gap-2">
            <button type="button" className={pageBtn} disabled={!cursors.length} onClick={() => setCursors((c) => c.slice(0, -1))}>Newer</button>
            <button type="button" className={pageBtn} disabled={!ss.data.next} onClick={() => ss.data?.next && setCursors((c) => [...c, ss.data!.next!])}>Older</button>
            <span className="text-xs text-fg-3">Page {cursors.length + 1}</span>
          </div>
        )}
      </div>
      <div className="grid gap-x-8 gap-y-4 xl:grid-cols-2 items-start">
        <div className="min-w-0">
          <SubHead>Tools used</SubHead>
          {!act.data ? <Rows n={3} /> : act.data.tools.length === 0 ? <div className="text-xs text-fg-3">No tool calls in this range.</div> : (
            <table className="tbl"><thead><tr><th scope="col">Tool</th><th scope="col" className="text-right">Uses</th><th scope="col" className="text-right">Failed</th><th scope="col" className="text-right">p50</th><th scope="col" className="text-right" title="Calls refused by the person or a rule">Refused</th></tr></thead>
              <tbody>{act.data.tools.slice(0, 12).map((t) => <tr key={t.tool}><td className="font-mono">{t.tool}</td><td className={num}>{fmtInt(t.uses)}</td><td className={num}>{t.uses ? fmtPct(t.failures, t.uses) : '—'}</td><td className={num}>{fmtMs(t.p50Ms)}</td><td className={num}>{t.rejected ? fmtInt(t.rejected) : '—'}</td></tr>)}</tbody></table>
          )}
          {act.data && act.data.tools.length > 12 && <p className="mt-1 text-xs text-fg-3">Top 12 of {fmtInt(act.data.tools.length)} tools.</p>}
        </div>
        <div className="min-w-0">
          <SubHead>Errors the client reported</SubHead>
          {!act.data ? <Rows n={2} /> : act.data.errors.length === 0 ? <div className="text-xs text-fg-3">None in this range.</div> : (
            <table className="tbl"><thead><tr><th scope="col">Error</th><th scope="col">Status</th><th scope="col" className="text-right">Count</th></tr></thead>
              <tbody>{act.data.errors.map((e) => <tr key={`${e.error}|${e.status}`}><td className="max-w-[20rem] truncate" title={e.error}>{e.error}</td><td className="font-mono">{e.status ?? '—'}</td><td className={num}>{fmtInt(e.count)}</td></tr>)}</tbody></table>
          )}
        </div>
      </div>
    </div>
  );
}
function SpeedByClient({ sub }: { sub: string }) {
  const st = useInsightStatus();
  const ready = insightReadiness(st.data, 'firstToken').ready;
  const act = usePersonActivity(sub, ready);
  if (!st.data) return <Rows n={2} />;
  if (!ready) return <NeedsSetting insight="firstToken" />;
  if (!act.data) return <Rows n={2} />;
  const rows: ClientRow[] = act.data.clients;
  if (!rows.length) return <div className="text-xs text-fg-3">No Claude Code requests in this range.</div>;
  const num = 'text-right tabular-nums';
  return (
    <>
      <NeedsSetting insight="clients" compact className="mb-1" />
      <table className="tbl"><thead><tr><th scope="col">Client</th><th scope="col">Version</th><th scope="col" className="text-right">Requests</th><th scope="col" className="text-right" title="Time to first token, as the client measured it">First token p50</th><th scope="col" className="text-right">p95</th><th scope="col" className="text-right">Duration p50</th></tr></thead>
        <tbody>{rows.map((c) => <tr key={`${c.entrypoint}|${c.version}`}><td>{clientLabel(c.entrypoint)}</td><td className="font-mono">{c.version ?? '—'}</td><td className={num}>{fmtInt(c.requests)}</td><td className={num}>{fmtMs(c.ttftP50)}</td><td className={num}>{fmtMs(c.ttftP95)}</td><td className={num}>{fmtMs(c.durationP50)}</td></tr>)}</tbody></table>
    </>
  );
}

/** What GET /users/:sub sends at most (api routes/users.ts: `limit 200` and `limit 50`). */
const TIMELINE_LIMIT = 200, DENIED_LIMIT = 50;
function Sections({ d, sub }: { d: UserDetailResp; sub: string }) {
  const { search } = useLocation();
  const uc = useUsageClients();
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: 300_000 });
  // /users/:sub returns the directory record without the activity rollup; take it from the People list
  // (same range, same query) so this page and the People table always agree.
  const list = useUsers();
  const u = d.user;
  const a = u.activity ?? list.data?.users.find((x) => x.sub === sub)?.activity ?? null;
  // Never a made-up 0: while the People list (which carries the activity rollup) loads, a placeholder; if it failed, "—".
  const actPending = !u.activity && !list.data && !list.error;
  const actFailed = !u.activity && !list.data && !!list.error;
  const act = (n: number | undefined) => (actPending ? <Skeleton h={22} w={48} /> : actFailed ? '—' : fmtInt(n ?? 0));
  const byModelRows = d.usage ? Object.entries(d.usage.byModel).sort((x, y) => y[1].cost - x[1].cost) : [];
  const client = uc.data?.users.find((x) => x.sub === sub);
  const policy = d.policyIndex != null ? c.data?.policies[d.policyIndex] : undefined;
  const mtd = !('unavailable' in d.spend) ? d.spend.rows.find((r) => r.period === 'monthly') : undefined;
  const logs = keepRange(`/activity/logs?user=${encodeURIComponent(u.email ?? u.sub)}`, search);
  const admin = useIsAdmin() && !d.activityHidden;
  return (
    <DetailLayout sections={admin ? SECTIONS : VIEWER_SECTIONS}>
      <DetailSection id="overview" title="Overview" icon={UserRound}>
        <div className="space-y-4">
          {!admin && <p className="text-sm text-fg-3">{ADMIN_ONLY_NOTE}</p>}
          {admin && <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            <Stat kicker="Requests" value={act(a?.requests)} sub="model requests in range" />
            <Stat kicker="Errors" value={act(a?.errors)} sub={a?.requests ? `${fmtPct(a.errors, a.requests)} of requests` : undefined} />
            <Stat kicker="Sign-ins" value={act(a?.sessions)} sub="session.mint in range" />
            <Stat kicker="Desktop fetches" value={act(a?.bootstraps)} sub="/user/bootstrap in range" />
          </div>}
          <div className="grid gap-x-8 gap-y-1.5 md:grid-cols-2">
            <KV rows={[
              ['sub', <Mono copy>{u.sub}</Mono>],
              ['Cognito status', <Badge sev="off" mono>{u.status}</Badge>],
              ['Groups', <PersonGroups user={u} />],
              ['Admin Center access', <ConsoleAccess user={u} />],
            ]} />
            <KV rows={[
              ['Resolved policy', d.policyIndex != null ? <Link to={keepRange(`/access/policies/${d.policyIndex}`, search)} className="text-accent">#{d.policyIndex}{policy ? ` ${policyTitle(policy)}` : ''}</Link> : <Badge sev="bad">no match → denied</Badge>],
              ['Created', fmtDateTime(u.created)],
              ['Last seen', a?.lastSeen ? <span title={fmtDateTime(a.lastSeen)}>{ago(a.lastSeen)}</span> : <span className="text-fg-3">not in range</span>],
            ]} />
          </div>
        </div>
      </DetailSection>

      {admin && <DetailSection id="activity" title="Activity" icon={Activity} right={<Link to={logs} className="text-accent">All events in Logs →</Link>}>
        <div className="space-y-4">
          <div><SubHead>Requests</SubHead><PersonRequests sub={u.sub} search={search} /></div>
          <div className="grid gap-x-8 gap-y-4 xl:grid-cols-2 items-start">
            <div className="min-w-0">
              <SubHead>Denied / failed</SubHead>
              {d.denied.length === 0 ? <div className="text-xs text-fg-3">None in this range.</div> : <EventList events={d.denied} maxH={160} more={{ limit: DENIED_LIMIT, href: logs }} />}
            </div>
            <div className="min-w-0">
              <SubHead>Recent events</SubHead>
              {d.timeline.length === 0 ? <div className="text-xs text-fg-3">No events in this range.</div> : <EventList events={d.timeline} maxH={280} more={{ limit: TIMELINE_LIMIT, href: logs }} />}
            </div>
          </div>
        </div>
      </DetailSection>}

      {admin && <DetailSection id="sessions" title="Sessions & tools" icon={ListChecks} note="From Claude Code's own events (Platform › Insights › Request events): terminal, Agent SDK, Desktop's Code tab and Cowork. Cost is Claude Code's list-price estimate.">
        <PersonSessions sub={u.sub} />
      </DetailSection>}

      {admin && <DetailSection id="performance" title="Performance" icon={Gauge} note="Duration is the gateway's own measure of each request (the ms on its audit line), for every client.">
        <SubHead>Latency by model</SubHead>
        {d.byModel.length === 0 ? <div className="text-xs text-fg-3">No model requests in this range.</div> : (
          <table className="tbl"><thead><tr><th scope="col">Model</th><th scope="col" className="text-right">Requests</th><th scope="col" className="text-right">Errors</th><th scope="col" className="text-right">Error rate</th><th scope="col" className="text-right">p50</th><th scope="col" className="text-right">p95</th></tr></thead>
            <tbody>{d.byModel.map((m) => <tr key={m.model}><td className="font-mono"><Dot id={m.model} />{m.model}</td><td className="text-right tabular-nums">{fmtInt(m.requests)}</td><td className="text-right tabular-nums">{fmtInt(m.errors)}</td><td className="text-right tabular-nums">{m.requests ? fmtPct(m.errors, m.requests) : '—'}</td><td className="text-right tabular-nums">{fmtMs(m.p50)}</td><td className="text-right tabular-nums">{fmtMs(m.p95)}</td></tr>)}</tbody></table>
        )}
        <div className="mt-4"><SubHead>Speed by client</SubHead><SpeedByClient sub={u.sub} /></div>
      </DetailSection>}

      {!admin && (
        <DetailSection id="usage" title="Spend caps" icon={BarChart3} note="The gateway meter, which is what caps enforce.">
          <SpendCaps spend={d.spend} user={u} />
        </DetailSection>
      )}
      {admin && <DetailSection id="usage" title="Usage & spend" icon={BarChart3} note="USD and tokens are Claude Code's list-price telemetry estimate for the selected range. Spend caps use the gateway meter, which is what caps enforce.">
        <div className="space-y-4">
          {!d.usage ? <Empty title="No telemetry for this person in the range" detail="Tokens and USD arrive from Claude Code / Desktop telemetry relayed by the gateway." /> : (
            <>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                <Stat kicker="USD (estimate)" value={fmtUsd(d.usage.cost)} />
                <Stat kicker="Tokens" value={fmtCompact(d.usage.tokens.total)} title={fmtInt(d.usage.tokens.total)} />
                <Stat kicker="Sessions" value={fmtInt(d.usage.sessions)} />
                <Stat kicker="Month to date (meter)" value={mtd ? fmtUsd(mtd.spendUsd) : u.spend ? fmtUsd(u.spend.monthToDate) : '—'} sub={mtd?.capUsd != null ? `of ${fmtUsd(mtd.capUsd)} cap` : undefined} />
              </div>
              <div>
                <SubHead>By model</SubHead>
                <table className="tbl">
                  <thead><tr><th scope="col">Model</th><th scope="col" className="text-right">USD</th><th scope="col" className="text-right">Input</th><th scope="col" className="text-right">Output</th><th scope="col" className="text-right">Cache read</th><th scope="col" className="text-right">Cache write</th><th scope="col">Share</th></tr></thead>
                  <tbody>{byModelRows.map(([model, m]) => (
                    <tr key={model}>
                      <td className="font-mono"><Dot id={model} />{model}</td>
                      <td className="text-right tabular-nums">{fmtUsd(m.cost)}</td>
                      <td className="text-right tabular-nums" title={fmtInt(m.input)}>{fmtCompact(m.input)}</td>
                      <td className="text-right tabular-nums" title={fmtInt(m.output)}>{fmtCompact(m.output)}</td>
                      <td className="text-right tabular-nums" title={fmtInt(m.cacheRead)}>{fmtCompact(m.cacheRead)}</td>
                      <td className="text-right tabular-nums" title={fmtInt(m.cacheCreation)}>{fmtCompact(m.cacheCreation)}</td>
                      <td><div className="flex items-center gap-2"><div className="h-1.5 w-20 rounded-full bg-panel-2 overflow-hidden" aria-hidden><div className="h-full rounded-full" style={{ background: modelColor(model), width: d.usage!.cost ? `${Math.min(100, (100 * m.cost) / d.usage!.cost)}%` : '0%' }} /></div><span className="tabular-nums text-sm text-fg-2">{fmtPct(m.cost, d.usage!.cost)}</span></div></td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </>
          )}
          <div className={d.usage ? 'grid gap-x-8 gap-y-4 xl:grid-cols-2 items-start' : undefined}>
            {d.usage && <div className="min-w-0"><SubHead>Cost over time</SubHead><CostOverTime sub={sub} /></div>}
            <div className="min-w-0"><SubHead>Spend caps (gateway meter)</SubHead><SpendCaps spend={d.spend} user={u} /></div>
          </div>
        </div>
      </DetailSection>}

      {admin && <DetailSection id="devices" title="Devices & clients" icon={Laptop}>
        {uc.isLoading ? <Rows n={2} /> : uc.data?.error ? <Empty title="Client telemetry unavailable" detail="CloudWatch telemetry could not be read." /> : <Devices user={client} newest={uc.data?.newestVersions ?? {}} />}
      </DetailSection>}

      <DetailSection id="policy" title="Policy" icon={ShieldCheck}>
        {d.policyIndex == null ? <Empty title="No policy matches" detail="This person is denied at sign-in." />
          : policy ? <PolicyCard policy={policy} models={c.data?.models} />
          : c.error ? <Empty title="Configuration unavailable" />
          : <Rows n={3} />}
      </DetailSection>
    </DetailLayout>
  );
}

/** Person detail: everything about one Cognito user, as rail sections. */
/** Invited, hasn't set a password yet: say so, and offer to resend the Cognito invitation. */
function ResendInvite({ username }: { username: string }) {
  const ob = useOnboarding();
  const [state, setState] = useState<'idle' | 'busy' | 'sent' | string>('idle');
  return (
    <span className="inline-flex items-center gap-2">
      <Badge sev="info">invited · hasn't signed in</Badge>
      {ob.data?.writable && (state === 'sent' ? <span className="text-xs text-ok">Invitation re-sent</span> : (
        <button type="button" className="text-xs text-accent disabled:opacity-50" disabled={state === 'busy'}
          onClick={async () => { setState('busy'); try { await resendInvite(username); setState('sent'); } catch (e) { setState(draftErrorMessage(e)); } }}>Resend invitation</button>
      ))}
      {state !== 'idle' && state !== 'busy' && state !== 'sent' && <span role="alert" className="text-xs text-bad">{state}</span>}
    </span>
  );
}

const ACTION_LABEL: Record<HistoryEntry['action'], string> = { suspended: 'Suspended', restored: 'Access restored', removed: 'Removed permanently', invite_revoked: 'Invite revoked' };

/** What the console did to this person's access, from the offboarding record: current state first, then history. */
function OffboardCallout({ o, inDirectory, access }: { o: NonNullable<UserDetailResp['user']['offboarding']> & Partial<Pick<OffboardRecord, 'history' | 'spendAtOffboard'>>; inDirectory: boolean; access: Access }) {
  const history = o.history ?? [];
  if (o.state === 'active' && !history.length && access !== 'signin_off') return null;
  const why = [o.reason ? REASON_LABEL[o.reason] : null, o.note].filter(Boolean).join(' · ');
  const head = o.state === 'suspended' ? `Suspended ${fmtDateTime(o.suspendedAt)} by ${o.suspendedBy ?? 'unknown'}`
    : o.state === 'removed' ? `Removed ${fmtDateTime(o.removedAt)} by ${o.removedBy ?? 'unknown'}`
    : o.state === 'invite_revoked' ? `Invite revoked ${fmtDateTime(o.removedAt)} by ${o.removedBy ?? 'unknown'}` : null;
  const body = access === 'suspend_incomplete' ? `${ACCESS_LABEL.suspend_incomplete.detail} Use Finish suspending in Actions.`
    : access === 'drift' ? 'Sign-in was turned back on outside the Admin Center, so they can sign in again. Restore access in Actions to finish (cap and Admin Center access back), or suspend again.'
    : access === 'signin_off' ? `${ACCESS_LABEL.signin_off.detail} Use Finish suspending in Actions.`
    : o.state === 'suspended' ? 'Sign-in is off and Claude requests are blocked. Restore access from Actions, or remove them permanently.'
    : !inDirectory ? 'No longer in the directory. Their spend history, logs and usage stay, labelled from the offboarding record.' : null;
  return (
    <section aria-label="Offboarding" className={cn('mb-4 rounded-ctl border border-line border-l-[3px] bg-panel px-4 py-3 text-sm', access === 'drift' || access === 'suspend_incomplete' || access === 'signin_off' ? 'border-l-warn' : 'border-l-bad')}>
      {access === 'signin_off' && o.state !== 'suspended' ? <p className="font-medium text-fg">{ACCESS_LABEL.signin_off.label}</p> : head && <p className="font-medium text-fg">{head}</p>}
      {why && <p className="mt-0.5 text-fg-2">{why}</p>}
      {body && <p className="mt-1 text-fg-2">{body}</p>}
      {o.unfinished.length > 0 && (
        <p className="mt-1 flex items-start gap-1.5 text-fg-2"><AlertTriangle size={13} className="mt-0.5 shrink-0 text-warn" aria-hidden />
          <span>Not finished: {o.unfinished.map((x) => `${STEP_LABEL[x.step] ?? x.step} (${x.message})`).join('; ')}</span></p>
      )}
      {o.spendAtOffboard && <p className="mt-1 text-xs text-fg-3">Spend this month when suspended: {fmtUsd(o.spendAtOffboard.spendUsd)}{o.spendAtOffboard.capUsd != null ? ` of a ${fmtUsd(o.spendAtOffboard.capUsd, 0)} cap` : ''}.</p>}
      {history.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-fg-2 hover:text-fg">History ({history.length})</summary>
          <ol className="mt-1.5 space-y-1 text-xs text-fg-2">
            {[...history].reverse().map((h, i) => (
              <li key={i}><span className="tabular-nums text-fg-3">{fmtDateTime(h.at)}</span> · {ACTION_LABEL[h.action]} by {h.by}{h.reason ? ` · ${REASON_LABEL[h.reason]}` : ''}{h.note ? ` · ${h.note}` : ''}
                {h.steps.some((x) => !x.ok) && <span className="text-bad"> · {h.steps.filter((x) => !x.ok).map((x) => STEP_LABEL[x.step] ?? x.step).join(', ')} failed</span>}</li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

export function Person() {
  const { sub = '' } = useParams();
  const { search } = useLocation();
  const q = useUserDetail(sub);
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: 300_000 });
  const d = q.data;
  useHashScroll(!!d);
  const status = (q.error as ApiError | null)?.status;
  const name = d?.user.email ?? sub;
  const crumbs = [{ label: 'Access', to: '/access/people' }, { label: 'People', to: '/access/people' }, { label: d?.user.email ?? (sub.length > 12 ? sub.slice(0, 8) + '…' : sub) }];
  // Back goes where they came from (People with its filters and page, Spend limits page 3, Cost…), else People.
  const back = useBackTo({ to: '/access/people', label: 'People' });
  const isAdmin = useIsAdmin();
  const ob = useOnboarding();
  const canManage = isAdmin && !!ob.data?.writable;
  const logs = keepRange(`/activity/logs?user=${encodeURIComponent(sub)}`, search);

  if (status === 404) {
    return <Page title={sub} crumbs={crumbs} back={back} lede="This sub is not in the Cognito user pool."><Empty title="Not in the Cognito directory" detail={isAdmin ? 'The user may have been deleted; the audit log can still hold their events.' : 'The user may have been deleted.'} action={isAdmin ? <Link to={logs} className="text-accent">Events in Logs →</Link> : undefined} /></Page>;
  }
  const policy = d?.policyIndex != null ? c.data?.policies[d.policyIndex] : undefined;
  const inDirectory = !!d && d.user.status !== 'NOT_IN_DIRECTORY';
  const off = d?.user.offboarding;
  const chips = d && (
    <>
      {!inDirectory && off && (off.state === 'removed' || off.state === 'invite_revoked')
        ? <Badge sev="off">{off.state === 'removed' ? 'Removed' : 'Invite revoked'}</Badge>
        : <UserStatusPill enabled={d.user.enabled} neverSignedIn={d.user.neverSignedIn} status={d.user.status} access={d.user.access} />}
      <ConsoleRoleBadge role={d.user.console} />
      {d.policyIndex != null
        ? <Link to={keepRange(`/access/policies/${d.policyIndex}`, search)} title="Resolved policy"><Badge sev="info" mono>#{d.policyIndex}{policy ? ` ${policyTitle(policy)}` : ''}</Badge></Link>
        : <Badge sev="off">no policy matched · gateway defaults</Badge>}
      {d.user.groups.map((g) => <Badge key={g} sev="off">{g}</Badge>)}
      {d.user.status === 'FORCE_CHANGE_PASSWORD' && accessOf(d.user) === 'invited' && <ResendInvite username={d.user.username} />}
    </>
  );
  const actions = d && inDirectory && canManage
    ? <PeopleActions people={[d.user]} capsEnforced={!!ob.data?.capsEnforced} align="right" />
    : undefined;
  const title = <span className="inline-flex items-center gap-2.5 min-w-0"><Avatar name={name} size={26} /><span className="truncate">{name}</span></span>;
  return (
    <Page title={title} crumbs={crumbs} back={back} chips={chips} actions={actions} lede={isAdmin ? 'Activity, usage, devices and policy for one person.' : 'Status, spend caps and policy for one person.'}>
      {d && (off || accessOf(d.user) === 'signin_off') && (
        <OffboardCallout o={off ?? { state: 'active', reason: null, note: null, suspendedAt: null, suspendedBy: null, removedAt: null, removedBy: null, unfinished: [] }} inDirectory={inDirectory} access={accessOf(d.user)} />
      )}
      {q.error ? (
        <>
          <Unavailable title="User detail unavailable" reason={status ? `HTTP ${status}` : undefined} message="The API could not read Cognito or the audit log for this person." hint="Sections fill in once AWS access is restored."  action={<Link to={logs} className="text-accent">Events in Logs →</Link>} />
          <DetailLayout sections={SECTIONS}>
            {SECTIONS.map((s) => <DetailSection key={s.id} id={s.id} title={s.label} collapsed summary="Not loaded; the user directory is unavailable" />)}
          </DetailLayout>
        </>
      ) : !d ? <Rows n={10} /> : <Sections d={d} sub={sub} />}
    </Page>
  );
}
