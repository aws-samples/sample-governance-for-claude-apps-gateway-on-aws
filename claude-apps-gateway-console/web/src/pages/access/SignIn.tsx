import { useMemo, type ReactNode } from 'react';
import { KeyRound, LogIn, RefreshCw, Ban, Smartphone, ShieldOff } from 'lucide-react';
import { usePosture, useSignins, useSigninFunnel, useDenials } from '@/lib/api';
import { useRange, rangeHours } from '@/lib/range';
import { Panel, Kpi, Badge, StateChip, Rows, Empty, KV, Mono, Skeleton } from '@/components/ui';
import { Page } from '@/components/page';
import { Funnel, LineSeries } from '@/components/charts';
import { fmtInt } from '@/lib/format';

/** Proportional bars for sign-in outcomes by reason. */
function ReasonBars({ rows }: { rows: Array<{ label: string; n: number }> }) {
  const max = Math.max(1, ...rows.map((r) => r.n));
  return (
    <div className="space-y-1.5">
      {rows.map((r) => (
        <div key={r.label} className="grid grid-cols-[1fr_96px_44px] items-center gap-2 text-sm">
          <span className="text-fg-2 truncate font-mono" title={r.label}>{r.label}</span>
          <div className="h-3 rounded-[3px] bg-panel-2 overflow-hidden"><div className="h-full rounded-[3px] bg-bad/60 transition-[width] duration-500" style={{ width: `${(100 * r.n) / max}%` }} /></div>
          <span className="text-right tabular-nums text-fg">{fmtInt(r.n)}</span>
        </div>
      ))}
    </div>
  );
}

/** Zero-filled hourly series per denial event type (same grouping Security uses). */
export function useDenialSeries(rows: Array<{ t: string; evt: string; n: number }> | undefined) {
  return useMemo(() => {
    const m = new Map<string, Record<string, number | string>>();
    for (const r of rows ?? []) { const row = m.get(r.t) ?? { t: r.t }; row[r.evt] = ((row[r.evt] as number) ?? 0) + r.n; m.set(r.t, row); }
    const keys = [...new Set((rows ?? []).map((r) => r.evt))];
    const series = [...m.values()].map((row) => { for (const k of keys) row[k] ??= 0; return row; }).sort((a, b) => String(a.t).localeCompare(String(b.t)));
    return { series, keys };
  }, [rows]);
}

const chips = (xs: string[], sev: 'ok' | 'info' | 'off', mono = false) => <div className="flex flex-wrap gap-1">{xs.map((x) => <Badge key={x} sev={sev} mono={mono}>{x}</Badge>)}</div>;

/** Sign-in (Dashboard): KPI strip → denials over time → device flow + reasons → identity provider facts. */
export function SignIn() {
  const { range } = useRange();
  const hours = rangeHours(range);
  const q = usePosture();
  const si = useSignins();
  const fl = useSigninFunnel();
  const den = useDenials();
  const { series: denSeries, keys: denKeys } = useDenialSeries(den.data);
  const p = q.data;
  const id = p?.identity;

  // Identity as two definition-list columns: who may sign in | how the session is issued.
  const identity: [Array<[ReactNode, ReactNode]>, Array<[ReactNode, ReactNode]>] | null = id ? [[
    ['Issuer', <Mono copy className="break-all">{id.issuer}</Mono>], ['Client', <Mono>{id.clientId}</Mono>],
    ['Email domains', id.allowedEmailDomains.length ? chips(id.allowedEmailDomains, 'ok', true) : <span className="text-fg-3">any</span>],
    ['Allowed groups', id.allowedGroups.length ? chips(id.allowedGroups, 'info') : <span className="text-fg-3">any</span>],
    ['Groups claim', <span className="inline-flex items-center gap-1.5" title="oidc.groups_claim"><StateChip state={!!id.groupsClaim} onLabel="Set" offLabel="Not set" />{id.groupsClaim && <Mono>{id.groupsClaim}</Mono>}</span>],
    ['Scopes', chips(id.scopes, 'off', true)],
    ['PKCE', <StateChip state={id.pkce} />],
    ['Callback', id.client?.callbackUrls?.length ? <div className="space-y-0.5">{id.client.callbackUrls.map((u) => <Mono key={u} className="break-all">{u}</Mono>)}</div> : '—'],
  ], [
    ['Claude app session', `${id.sessionTtlHours} h · offboarding latency`],
    ['JWT secrets', `${id.jwtSecretEntries} (rotation = add, wait TTL, remove)`],
    ['MFA', id.pool ? <span className="inline-flex items-center gap-1.5"><StateChip state={id.pool.mfa !== 'OFF'} />{id.pool.mfa !== 'OFF' && <Badge sev="off" mono>{id.pool.mfa}</Badge>}</span> : '—'],
    ['Self sign-up', id.pool ? <StateChip state={id.pool.adminCreateOnly} onLabel="Admin-only" offLabel="Open" /> : '—'],
    ['Password min length', String(id.pool?.passwordPolicy?.MinimumLength ?? '—')],
    ['Refresh token', id.client?.refreshTokenValidity],
  ]] : null;

  return (
    <Page>

      <div className="grid gap-4 grid-cols-1 sm:grid-cols-3 items-start">
        {!si.data && !si.error ? Array.from({ length: 3 }).map((_, i) => <Panel key={i}><div className="pt-4 space-y-3"><Skeleton h={10} w={80} /><Skeleton h={28} w={120} /><Skeleton h={10} w={160} /></div></Panel>) : (<>
          <Kpi icon={LogIn} kicker="Sign-ins issued" value={si.data ? fmtInt(si.data.issued) : '—'} sub="devices signed in" hint="session.mint events: a device completed the sign-in flow." />
          <Kpi icon={RefreshCw} kicker="Silent refreshes" value={si.data ? fmtInt(si.data.refreshes) : '—'} sub="renewed without a prompt" hint="session.refresh events: tokens renewed without a prompt." />
          <Kpi icon={Ban} kicker="Denied" value={si.data ? <span className={si.data.denied ? 'text-bad' : undefined}>{fmtInt(si.data.denied)}</span> : '—'} sub="refused before sign-in" hint="auth.denied + desktop_bootstrap.denied." />
        </>)}
      </div>

      <Panel icon={Ban} title="Denials over time" subtitle="Rejected requests per hour, by event type" source="auth.denied · access.denied · 4xx/5xx"
        note={<>auth.denied:missing_token on /user/bootstrap and /api/hello is expected: clients probe before signing in.{p && p.denials24h.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{p.denials24h.map((d) => <Badge key={d.evt + d.reason} sev="off" mono>{d.evt}{d.reason ? `:${d.reason}` : ''} × {d.n}</Badge>)}</div>}</>}>
        {den.error ? <Empty title="Denials unavailable" detail="The audit log did not answer in time." /> : !den.data ? <Skeleton h={200} /> : denSeries.length === 0 ? <Empty title="No denials in range" /> : <LineSeries data={denSeries} keys={denKeys.map((k) => ({ k, name: k }))} hours={hours} />}
      </Panel>

      <div className="grid gap-4 xl:grid-cols-3 items-start">
        <Panel icon={Smartphone} title="Device flow" subtitle={`Device-code steps · last ${range}`} source="Audit log" queries={fl.data?.queries} className="xl:col-span-2">
          {fl.error ? <Empty title="Device flow unavailable" detail="The audit log did not answer in time." /> : !fl.data ? <Rows n={4} /> : <Funnel steps={fl.data.steps.filter((s) => !s.step.startsWith('desktop_bootstrap')).map((s) => ({ label: s.step, n: s.n }))} />}
        </Panel>
        <Panel icon={ShieldOff} title="Sign-ins by reason and path" subtitle={`Refusal reasons and probed paths · last ${range}`} source="session.* · auth.denied · desktop_bootstrap.denied" queries={si.data?.queries} note={si.data?.note}>
          {si.error ? <Empty title="Sign-in outcomes unavailable" /> : !si.data ? <Rows n={6} /> : (<>
            <div className="kicker">By reason</div>
            <div className="mt-1.5">{si.data.byReason.length === 0 ? <Empty title="No denials in this range" /> : <ReasonBars rows={si.data.byReason.map((r) => ({ label: `${r.evt} · ${r.reason ?? 'unspecified'}`, n: r.n }))} />}</div>
            {si.data.byPath.length > 0 && (<>
              <div className="mt-3 kicker">By path</div>
              <ul className="mt-1.5 space-y-1">{si.data.byPath.slice(0, 8).map((r) => <li key={r.path} className="flex justify-between gap-3 text-sm"><span className="font-mono text-fg-2 truncate" title={r.path}>{r.path}</span><span className="tabular-nums">{fmtInt(r.n)}</span></li>)}</ul>
            </>)}
          </>)}
        </Panel>
      </div>

      <Panel icon={KeyRound} title="Identity" subtitle="Who may sign in and how the session is issued" source="gateway.yaml oidc · Cognito DescribeUserPool">
        {q.error ? <Empty title="Identity provider facts unavailable" detail="The security posture endpoint did not answer." /> : !identity ? <Rows n={8} /> : (
          <div className="grid gap-x-8 gap-y-1.5 lg:grid-cols-2"><KV rows={identity[0]} /><KV rows={identity[1]} /></div>
        )}
      </Panel>
    </Page>
  );
}
