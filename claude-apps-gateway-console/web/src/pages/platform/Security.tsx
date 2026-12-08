import { Link } from 'react-router-dom';
import { Clock, Database, Fingerprint, LogIn } from 'lucide-react';
import { useApi, useGuardrail, usePosture, useSignins } from '@/lib/api';
import { GuardrailPanel } from '@/components/GuardrailPanel';
import { rangeHours, useRange } from '@/lib/range';
import type { Meta } from '@shared/types';
import { Panel, Kpi, Badge, EnforcementBadge, StateChip, Rows, KV, Mono, Skeleton, Unavailable } from '@/components/ui';
import { ago, fmtInt } from '@/lib/format';
import { Page } from '@/components/page';

// Facts only: no score, findings or warnings. Nothing re-checks posture between page loads or keeps its history, so
// the page reports what AWS and gateway.yaml say right now and leaves the judgement to the reader.

export function Security() {
  const q = usePosture();
  const si = useSignins();
  const gr = useGuardrail();
  const { range } = useRange();
  const enforcedGr = gr.data?.enforced[0];
  const meta = useApi<Meta>('/meta', undefined, { ranged: false, refetchInterval: 120_000 });
  const cs = meta.data?.consoleSession;
  if (q.error) return <Page><Unavailable title="Security posture unavailable" message="The posture checks did not answer (config, Cognito, ELB, ACM, Secrets Manager)." hint="Retry with Refresh all in the top bar." /></Page>;
  const p = q.data;

  return (
    <Page>
      <div className="grid gap-4 grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 items-stretch">
        {!p ? Array.from({ length: 4 }).map((_, i) => <Panel key={i}><div className="pt-4 space-y-3"><Skeleton h={10} w={80} /><Skeleton h={28} w={120} /></div></Panel>) : (<>
          <Kpi icon={LogIn} kicker="Denied sign-ins" value={si.data ? fmtInt(si.data.denied) : '—'} sub={<Link to="/access/sign-in" className="text-accent">in the selected range → Sign-in</Link>} hint="auth.denied and desktop_bootstrap.denied events in the gateway audit log." />
          <Kpi icon={Fingerprint} kicker="Sign-in MFA" value={<span className="text-lg">{p.identity.pool?.mfa ? p.identity.pool.mfa.toLowerCase() : '—'}</span>} sub={`Claude apps: ${p.identity.sessionTtlHours} h sessions`} hint={`Cognito user pool MFA setting, read now. Claude Desktop and Claude Code sessions last gateway.yaml session.ttl_hours; the gateway signs them with ${p.identity.jwtSecretEntries} JWT key${p.identity.jwtSecretEntries === 1 ? '' : 's'}.`} />
          <Kpi icon={Clock} kicker="Admin Center sessions" value={<span className="text-lg">{cs ? `${cs.idleMinutes} min idle` : 'no sign-in'}</span>} sub={cs ? `sign in again after ${cs.maxHours} h` : 'local dev server'}
            hint="The Admin Center's own sign-in: it signs out after this long without keyboard or mouse input (with a warning 2 minutes before), and sessions end after the maximum however active. Set at deploy: .env CONSOLE_SESSION_IDLE_MINUTES and CONSOLE_SESSION_MAX_HOURS." />
          <Kpi icon={Database} kicker="Secrets" value={p.secrets.length} sub={`${p.secrets.filter((x) => x.rotationEnabled).length} rotate automatically`} hint="Secrets Manager metadata only; values are never read." />
        </>)}
      </div>

      <div className="grid gap-4 xl:grid-cols-[1fr_1.4fr] items-start">
        <Panel icon={Database} title="Data & secrets" subtitle="Prompts, logging, image and secrets" source="Secrets Manager · Bedrock · ECR">
          {!p ? <Rows n={8} /> : (<div className="space-y-4">
            <KV rows={[
              ['Prompts at gateway', <Badge sev="ok">{p.dataHandling.promptStorage}</Badge>],
              ['Bedrock invocation logging', p.dataHandling.bedrockInvocationLogging == null ? '—' : <span className="inline-flex items-center gap-1.5"><StateChip state={p.dataHandling.bedrockInvocationLogging} />{p.dataHandling.bedrockInvocationLogging && <span className="text-sm text-fg-2">{p.dataHandling.bedrockInvocationLoggingStoresText === false ? 'metadata only' : 'stores prompts'}</span>}</span>],
              ['Bedrock guardrail', enforcedGr ? <StateChip state onLabel={`Enforced · v${enforcedGr.version}`} />
                : p.dataHandling.upstreamGuardrail ? <StateChip state onLabel="Per request (gateway.yaml)" />
                : gr.data ? <StateChip state={false} offLabel="None" /> : '—'],
              ['Telemetry signals', p.dataHandling.telemetrySignals.length ? <div className="space-y-1">{p.dataHandling.telemetrySignals.map((t) => <div key={t.url} className="flex items-center gap-1.5 flex-wrap"><Mono className="break-all">{t.url}</Mono>{(['metrics', 'logs', 'traces'] as const).map((k) => <span key={k} className="inline-flex items-center gap-1 text-xs text-fg-3">{k} <StateChip state={t[k]} /></span>)}</div>)}</div> : <span className="text-fg-3">none</span>],
              ['Image', p.image ? <span><Mono>{p.image.ref.split('/').pop() ?? ''}</Mono><div className="text-xs text-fg-3">pushed {ago(p.image.pushedAt)} · scan {p.image.scanStatus ?? '—'} {p.image.findings ? JSON.stringify(p.image.findings) : ''}</div></span> : '—'],
            ]} />
            <div><div className="kicker mb-1">Secrets (metadata only)</div>
              <table className="tbl"><thead><tr><th scope="col">Name</th><th scope="col">Changed</th><th scope="col">Rotation</th></tr></thead><tbody>{p.secrets.map((s) => <tr key={s.name}><td className="font-mono text-xs">{s.name}</td><td className="text-fg-2">{ago(s.lastChanged)}</td><td><StateChip state={s.rotationEnabled} onLabel="Automatic" offLabel="Manual" /></td></tr>)}</tbody></table></div>
          </div>)}
        </Panel>
        <Panel icon={Fingerprint} title="Enforcement map" subtitle="Who enforces each control and whether devices can bypass it" source="gateway.yaml · inferred device posture">
          {!p ? <Rows /> : (<table className="tbl"><thead><tr><th scope="col">Control</th><th scope="col">Enforced</th><th scope="col">Bypassable?</th><th scope="col">State</th></tr></thead>
            <tbody>{p.enforcement.map((e) => <tr key={e.control}><td className="font-medium">{e.control}</td><td><EnforcementBadge e={e.enforcement} /></td><td className="text-sm text-fg-2">{e.bypassable}</td><td className="text-sm text-fg-2">{e.state}</td></tr>)}</tbody></table>)}
          <div className="mt-3 kicker">Device posture (inferred)</div>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-fg-2">{p?.devicePosture.map((d) => <li key={d.id}>{d.text}</li>)}</ul>
        </Panel>
      </div>

      <GuardrailPanel q={gr} hours={rangeHours(range)} />
    </Page>
  );
}
