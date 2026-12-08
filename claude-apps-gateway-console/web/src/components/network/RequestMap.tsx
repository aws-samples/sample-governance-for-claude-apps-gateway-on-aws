// Request path as a still topology:
// - two figures inside each node, and a ring split by outcome;
// - colour only when something crosses a threshold, and a label where a request stopped (who owns the fix); the
//   timeline above picks the window (see Timeline);
// - links switch between what they show (requests · stopped · latency).
// Nothing animates. Each node is a button that opens its details.
import { useState, type ReactNode } from 'react';
import { cn } from '@/components/ui';
import { fmtInt, fmtMs } from '@/lib/format';
import type { NetworkResp, Via } from '@/lib/network';

export type Stage = 'internet' | 'waf' | 'alb' | 'gateway' | 'upstream';
type Tone = 'neutral' | 'ok' | 'warn' | 'bad';
type LinkMetric = 'requests' | 'stopped' | 'latency';
const TRACK: Record<Tone, string> = { neutral: 'var(--net-track)', ok: 'var(--net-track)', warn: 'var(--net-track-warn)', bad: 'var(--net-track-bad)' };
/** One hue per place a request stops (tokens.css --net-*): served green · edge red / yellow · sign-in orange · policy violet. */
export const SEG = {
  passed: 'var(--net-flow)', blocked: 'var(--net-blocked)', would: 'var(--net-would)', missing: 'var(--net-missing)', invalid: 'var(--net-invalid)',
  rejected: 'var(--net-policy)', answered: 'var(--net-served)', upstream: 'var(--net-upstream)',
};
const LEGEND: Array<[keyof typeof SEG, string]> = [['passed', 'passed on'], ['blocked', 'blocked at the edge'], ['would', 'would block'], ['missing', 'no token'], ['invalid', 'invalid token'], ['rejected', 'rejected by policy'], ['answered', 'answered']];
const SHORT: Record<string, string> = { secretsmanager: 'Secrets', logs: 'Logs', monitoring: 'Metrics', 'ecr.dkr': 'ECR', s3: 'S3' };
// How a call leaves the VPC is a config fact, shown neutrally (dashed = over the internet), not as a warning.
const VIA: Record<Via, { label: string; tone: Tone }> = { endpoint: { label: 'private endpoint', tone: 'neutral' }, nat: { label: 'via NAT', tone: 'neutral' }, internet: { label: 'over the internet', tone: 'neutral' }, none: { label: 'no route', tone: 'neutral' } };

/** A node: ring (track coloured only past a threshold; segments = outcome shares), two figures inside, captions under. */
function Node({ label, value, unit, caption, tone, segments = [], size = 104, valueClass, onOpen, children }: {
  label: string; value: ReactNode; unit: string; caption?: ReactNode; tone: Tone; segments?: Array<{ v: number; color: string; name: string }>;
  size?: number; valueClass?: string; onOpen: () => void; children?: ReactNode;
}) {
  const r = size / 2 - 6, c = 2 * Math.PI * r, total = segments.reduce((a, s) => a + s.v, 0);
  let off = 0;
  const desc = segments.filter((s) => s.v).map((s) => `${s.name} ${fmtInt(s.v)}`).join(', ');
  return (
    <div className="flex min-w-0 flex-col items-center text-center">
      <button type="button" onClick={onOpen} aria-label={`${label}: ${value} ${unit}${desc ? ` (${desc})` : ''}. Open details`}
        className="group relative grid shrink-0 place-items-center rounded-full focus-visible:outline-offset-4" style={{ width: size, height: size }}>
        <svg width={size} height={size} className="absolute inset-0" aria-hidden>
          <circle cx={size / 2} cy={size / 2} r={r} fill="var(--panel)" stroke={TRACK[tone]} strokeWidth={8} />
          {total > 0 && segments.map((s) => {
            if (!s.v) return null;
            const len = Math.max(2, (c * s.v) / total);
            const el = <circle key={s.name} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={s.color} strokeWidth={8} strokeDasharray={`${len} ${c}`} strokeDashoffset={-off} transform={`rotate(-90 ${size / 2} ${size / 2})`} />;
            off += len; return el;
          })}
        </svg>
        <span className="relative leading-tight">
          <span className={cn('block text-xl font-semibold tabular-nums', valueClass ?? 'text-fg')}>{value}</span>
          <span className="block text-xs text-fg-2">{unit}</span>
        </span>
      </button>
      {/* Captions may be wider than the node column: they sit under the circle, clear of the link labels. */}
      <div className="flex w-[220px] flex-col items-center">
        <span className="mt-2 text-sm font-semibold text-fg">{label}</span>
        {caption && <span className={cn('text-xs', tone === 'warn' ? 'text-warn' : tone === 'bad' ? 'text-bad' : 'text-fg-3')}>{caption}</span>}
        {children}
      </div>
    </div>
  );
}

/** A link between two nodes: thickness ~ log(requests), label per the chosen metric. */
function Link({ label, n, max }: { label: ReactNode; n: number; max: number }) {
  const h = n > 0 ? 2 + (8 * Math.log10(n + 1)) / Math.log10(max + 1) : 2;
  return (
    <div className="flex min-w-[44px] flex-col items-stretch pt-[34px]" aria-hidden>
      <span className="mb-1 truncate text-center text-xs tabular-nums text-fg-2">{label}</span>
      <span className="relative block rounded-full bg-net-flow/60" style={{ height: h }}>
        <span className="absolute -right-1 top-1/2 -translate-y-1/2 border-y-[6px] border-l-[8px] border-y-transparent border-l-net-flow-head" />
      </span>
    </div>
  );
}

function ServiceBox({ title, detail, tone, primary, dashed, onOpen, children }: { title: string; detail: string; tone: Tone; primary?: boolean; dashed?: boolean; onOpen: () => void; children?: ReactNode }) {
  return (
    <button type="button" onClick={onOpen} className={cn('w-full rounded-[10px] border px-3.5 py-2 text-left hover:border-line-strong',
      primary ? 'border-net-flow bg-accent-soft' : dashed ? 'border-dashed border-line-strong bg-panel' : 'border-line bg-panel')}>
      <span className="flex items-baseline justify-between gap-2"><span className="text-sm font-semibold text-fg">{title}</span><span className={cn('truncate text-xs', tone === 'warn' ? 'text-warn' : 'text-fg-2')}>{detail}</span></span>
      {children}
    </button>
  );
}

export function RequestMap({ d, coverageSince, edgeLogged = true, onOpen }: { d: NetworkResp; coverageSince: string | null; edgeLogged?: boolean; onOpen: (s: Stage) => void }) {
  const [metric, setMetric] = useState<LinkMetric>('requests');
  const p = d.path, g = p.gateway, up = p.upstream;
  const edgeN = p.internet?.requests ?? 0, blocked = p.waf?.blocked ?? 0, would = p.waf?.wouldBlock ?? 0;
  const refused = g.refusedBeforeSignIn ?? 0, answered = g.answered ?? 0, rejected = (g.rejectedAfterSignIn ?? 0);
  const max = Math.max(1, edgeN, refused + answered);
  const since = coverageSince ? ` since ${coverageSince.slice(11, 16)}` : '';
  const albOpen = (p.alb?.ingress ?? []).includes('0.0.0.0/0');
  const gwTotal = refused + answered + rejected;
  const upName = d.upstream?.label ?? 'Upstream';
  const upVia = d.upstream ? VIA[d.upstream.via] : null;
  const signIn = d.egress.find((e) => /sign-in/.test(e.label));
  // No web ACL (CONNECTIVITY=internal without WAF=true): no WAF hop and no edge figures, rather than a WAF showing zeros.
  // A web ACL that couldn't be read keeps its hop, marked unavailable.
  const wafDown = !d.waf && !!d.wafError;
  const hasWaf = d.waf != null || wafDown;
  const edge = hasWaf && edgeLogged;
  // Where requests come from: an internal load balancer is reached over the customer's own network.
  const source = p.alb?.scheme === 'internal' ? 'Your network' : 'Internet';
  const priv = d.egress.filter((e) => e !== signIn && !e.label.startsWith(upName) && e.via === 'endpoint');

  // Ring outlines take colour only from what's measured over the selected range, or from status AWS monitors itself
  // (target health, ECS task count). Config facts (open ingress, allowlist drift) never colour a node.
  const tone = {
    waf: ((p.waf?.wouldBlockOwn ?? 0) > 0 ? 'warn' : 'ok') as Tone,
    alb: (p.alb && p.alb.healthy < p.alb.targets.length ? 'bad' : 'ok') as Tone,
    gateway: (p.tasks.running < p.tasks.desired ? 'bad' : gwTotal && refused / gwTotal > 0.5 ? 'warn' : 'ok') as Tone,
    upstream: ((up?.errors ?? 0) > 0 ? 'warn' : 'ok') as Tone,
  };
  const L = {
    l1: !hasWaf ? '' : wafDown ? 'unavailable' : !edgeLogged ? 'no WAF log' : metric === 'requests' ? `${fmtInt(edgeN)} requests` : metric === 'stopped' ? `${fmtInt(blocked)} blocked` : '—',
    l2: !edgeLogged ? '—' : metric === 'requests' ? `${fmtInt(Math.max(0, edgeN - blocked))} allowed` : metric === 'stopped' ? `${fmtInt(would)} would block` : '—',
    l3: metric === 'requests' ? `→ ${p.alb?.healthy ?? 0}/${p.alb?.targets.length ?? 0} targets` : metric === 'stopped' ? '—' : '—',
    up: metric === 'requests' ? fmtInt(p.tasks.modelRequests ?? 0) : metric === 'stopped' ? `${fmtInt(rejected + (g.overCap ?? 0))} rejected` : up?.p50 != null ? `${fmtMs(up.p50)} median` : '—',
  };

  return (
    <div>
      <div className="mb-2 flex justify-end">
        <div role="radiogroup" aria-label="Links show" className="inline-flex items-center gap-1 text-sm">
          <span className="mr-1 text-fg-3">Links show</span>
          {(['requests', 'stopped', 'latency'] as LinkMetric[]).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={metric === m} onClick={() => setMetric(m)}
              className={cn('rounded-ctl px-2 py-0.5', metric === m ? 'bg-accent-soft font-medium text-accent' : 'text-fg-2 hover:text-fg')}>{m === 'requests' ? 'Requests' : m === 'stopped' ? 'Stopped' : 'Latency'}</button>
          ))}
        </div>
      </div>
      {/* Side padding: captions (220px) are wider than the end nodes, so leave room for them inside the card. */}
      <div className={cn('grid items-start gap-x-1 pl-8 pr-14 xl:pr-0', hasWaf
        ? 'xl:grid-cols-[104px_minmax(56px,1fr)_104px_minmax(56px,1fr)_104px_minmax(56px,1fr)_112px_minmax(28px,0.5fr)_minmax(220px,260px)] grid-cols-[104px_minmax(32px,1fr)_104px_minmax(32px,1fr)_104px_minmax(32px,1fr)_112px]'
        : 'xl:grid-cols-[104px_minmax(56px,1fr)_104px_minmax(56px,1fr)_112px_minmax(28px,0.5fr)_minmax(220px,260px)] grid-cols-[104px_minmax(32px,1fr)_104px_minmax(32px,1fr)_112px]')}>
        <Node label={source} value={edge ? fmtInt(p.internet?.ips ?? 0) : '—'} unit="source IPs" tone="neutral" onOpen={() => onOpen('internet')}
          caption={!hasWaf ? 'No WAF, so no edge log' : wafDown ? "The WAF couldn't be read" : !edgeLogged ? 'No WAF log for this window' : [p.edge?.tokenShare != null ? `${Math.round(p.edge.tokenShare * 100)}% sent a token` : '', since ? `WAF log${since}` : ''].filter(Boolean).join(' · ') || undefined} />
        {hasWaf && <Link label={L.l1} n={edgeN} max={max} />}
        {hasWaf && <Node label="WAF" value={edgeLogged ? fmtInt(blocked) : '—'} unit="blocked" tone={edgeLogged ? tone.waf : 'neutral'} onOpen={() => onOpen('waf')} valueClass={edgeLogged && blocked ? 'text-bad' : undefined}
          segments={[{ v: blocked, color: SEG.blocked, name: 'blocked' }, { v: would, color: SEG.would, name: 'would block' }, { v: Math.max(0, edgeN - blocked - would), color: SEG.passed, name: 'passed on' }]}
          caption={wafDown ? "Couldn't read the web ACL" : !edgeLogged ? `${d.waf?.rules.filter((r) => r.mode === 'count').length ?? 0} rules counting · no log for this window` : p.waf?.counting ? `+${fmtInt(would)} if counting rules enforce${p.waf.wouldBlockOwn ? ` · ${p.waf.wouldBlockOwn} yours` : ''}` : 'All rules enforced'}>
          {edgeLogged && <span className="mt-1 text-xs text-fg-3">Edge: {d.waf?.rules.filter((r) => r.mode === 'block' && r.matched).map((r) => `${r.label} ${r.matched}`).join(' · ') || 'nothing blocked'}</span>}
        </Node>}
        <Link label={hasWaf ? L.l2 : ''} n={Math.max(0, edgeN - blocked)} max={max} />
        <Node label="Load balancer" value={p.alb?.listeners.map((l) => l.port).join(', ') ?? '—'} unit={p.alb?.listeners[0]?.protocol ?? ''} tone={tone.alb} onOpen={() => onOpen('alb')}
          caption={albOpen ? 'open to 0.0.0.0/0' : p.alb?.scheme} />
        <Link label={L.l3} n={Math.max(0, edgeN - blocked)} max={max} />
        <Node label="Gateway" value={fmtInt(refused)} unit="refused" tone={tone.gateway} size={112} onOpen={() => onOpen('gateway')} valueClass={refused ? 'text-net-signin-fg' : undefined}
          segments={[{ v: g.missingToken ?? 0, color: SEG.missing, name: 'no token' }, { v: g.invalidToken ?? 0, color: SEG.invalid, name: 'invalid token' }, { v: rejected, color: SEG.rejected, name: 'rejected by policy' }, { v: answered, color: SEG.answered, name: 'answered' }]}
          caption={`${p.tasks.running}/${p.tasks.desired} tasks${g.people != null ? ` · ${g.people} ${g.people === 1 ? 'person' : 'people'} signed in` : ''}`}>
          <span className="mt-1 whitespace-nowrap text-xs text-fg-3">No token {fmtInt(g.missingToken ?? 0)} · invalid token {fmtInt(g.invalidToken ?? 0)}</span>
          <span className="whitespace-nowrap text-xs text-fg-3">Model not allowed {fmtInt(g.notAllowed ?? 0)} · over cap {fmtInt(g.overCap ?? 0)}</span>
        </Node>
        {/* fan-out to what the gateway calls (wide screens; below that the boxes sit under the map) */}
        <div className="relative hidden h-[200px] xl:block">
        <span className="absolute left-1/2 top-[14px] -translate-x-1/2 whitespace-nowrap text-xs tabular-nums text-fg-2">{L.up}</span>
        <svg className="h-[200px] w-full" viewBox="0 0 100 200" preserveAspectRatio="none" aria-hidden>
          <path d="M0,56 C50,56 50,41 100,41" fill="none" stroke="var(--net-flow)" strokeOpacity={0.6} strokeWidth="7" vectorEffect="non-scaling-stroke" />
          <path d="M0,56 C50,56 50,113 100,113" fill="none" stroke={signIn?.via === 'internet' ? 'var(--line-strong)' : 'var(--net-flow)'} strokeOpacity={signIn?.via === 'internet' ? 1 : 0.6} strokeWidth="2.5" strokeDasharray={signIn?.via === 'internet' ? '6 5' : undefined} vectorEffect="non-scaling-stroke" />
          <path d="M0,56 C50,56 50,165 100,165" fill="none" stroke="var(--net-flow)" strokeOpacity={0.6} strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
        </svg>
        </div>
        <div className="col-span-full mt-4 grid gap-3 sm:grid-cols-3 xl:col-span-1 xl:mt-0 xl:grid-cols-1">
          <ServiceBox primary title={d.upstream?.region ? `${upName} · ${d.upstream.region}` : upName} detail={upVia?.label ?? ''} tone={upVia?.tone ?? 'neutral'} onOpen={() => onOpen('upstream')}>
            <span className="mt-1 flex items-baseline gap-1.5 whitespace-nowrap"><span className="text-xl font-semibold tabular-nums text-ok">{fmtInt(p.tasks.modelRequests ?? 0)}</span><span className="text-xs text-fg-2">model calls</span></span>
            <span className="block truncate text-xs text-fg-2"><span className={up?.errors ? 'font-semibold text-bad' : undefined}>{fmtInt(up?.errors ?? 0)} errors</span>{up?.p50 != null ? ` · median ${fmtMs(up.p50)}` : ''}{up?.models ? ` · ${up.models} models` : ''}</span>
          </ServiceBox>
          {signIn && <ServiceBox title={signIn.label.replace(/ \(sign-in\)$/, '')} detail={`sign-in ${VIA[signIn.via].label}`} tone={VIA[signIn.via].tone} dashed={signIn.via === 'internet'} onOpen={() => onOpen('upstream')} />}
          <ServiceBox title="AWS services" detail={priv.length ? 'private endpoints' : ''} tone="neutral" onOpen={() => onOpen('upstream')}>
            {priv.length > 0 && <span className="mt-0.5 block text-xs text-fg-2">{priv.map((e) => SHORT[e.service] ?? e.label.replace(/ \(.*\)$/, '')).join(' · ')}</span>}
          </ServiceBox>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-2">
        {LEGEND.filter(([k]) => hasWaf || (k !== 'blocked' && k !== 'would')).map(([k, name]) => <span key={k} className="inline-flex items-center gap-1.5"><i className="h-2.5 w-2.5 rounded-sm" style={{ background: SEG[k] }} aria-hidden />{name}</span>)}
        <span className="ml-auto text-fg-3" title="WAF: in this range, a counting rule matched your own clients. Load balancer: a target failing its health check (red). Gateway: more than half of its requests refused in this range, or fewer tasks running than desired (red). Upstream: any upstream error in this range.">Ring outline turns amber or red only past a threshold ⓘ</span>
      </div>
    </div>
  );
}
