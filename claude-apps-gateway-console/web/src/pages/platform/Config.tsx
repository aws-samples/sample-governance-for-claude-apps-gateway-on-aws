import { useEffect, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronRight, Settings, Globe, KeyRound, Database, Cloud, Radio, Network, KeySquare, FileCode2, type LucideIcon } from 'lucide-react';
import { useApi, type ConfigResp } from '@/lib/api';
import { Panel, KV, Code, Json, Rows, Badge, Mono, EnforcementBadge, PropagationBadge, IconTile, StateChip, Empty } from '@/components/ui';
import { Page } from '@/components/page';
import type { Meta } from '@shared/types';

/** One gateway.yaml section: icon tile + kicker + badges, then the body. */
function Section({ icon, kicker, right, children, className }: { icon: LucideIcon; kicker: string; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={`rounded-card border border-line bg-panel-2/40 p-4 min-w-0 ${className ?? ''}`}>
      <div className="flex items-center gap-2 mb-3 flex-wrap"><IconTile icon={icon} /><div className="kicker">{kicker}</div>{right}</div>
      {children}
    </div>
  );
}

/** Collapsed raw view of a section, so the definition rows stay the primary read. */
function RawJson({ value }: { value: unknown }) {
  return (
    <details className="group mt-3">
      <summary className="cursor-pointer select-none list-none inline-flex items-center gap-1.5 text-xs text-fg-3 hover:text-fg"><ChevronRight size={12} className="transition-transform group-open:rotate-90" aria-hidden /> Raw JSON</summary>
      <div className="mt-2"><Json value={value} maxH={260} /></div>
    </details>
  );
}

const isScalar = (v: unknown) => v == null || ['string', 'number', 'boolean'].includes(typeof v);
const scalarText = (v: unknown): ReactNode => (typeof v === 'boolean' ? <StateChip state={v} /> : v == null ? null : <Mono className="break-all">{String(v)}</Mono>);
/** Definition rows for the scalar (and scalar-array) keys of a section; nested objects stay in Raw JSON. */
function scalarRows(obj: Record<string, unknown>): Array<[ReactNode, ReactNode]> {
  return Object.entries(obj).flatMap(([k, v]): Array<[ReactNode, ReactNode]> => {
    if (isScalar(v)) return [[k, scalarText(v)]];
    if (Array.isArray(v) && v.every(isScalar)) return [[k, v.length ? <div className="flex flex-wrap gap-1">{v.map((x) => <Badge key={String(x)} sev="off" mono>{String(x)}</Badge>)}</div> : <span className="text-fg-3">empty</span>]];
    return [];
  });
}
const asText = (v: unknown, empty: string) => (JSON.stringify(v) === '{}' ? empty : JSON.stringify(v));

/** Configuration (Reference): gateway.yaml by section, the redacted file, and console facts. One page, no tabs. */
export function Config() {
  const loc = useLocation();
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false });
  const meta = useApi<Meta & { taskDefinition?: string }>('/meta', undefined, { ranged: false });
  const d = c.data;
  // Deep links (#sections, #yaml, #console, incl. old ?tab= redirects) scroll once the data has rendered.
  useEffect(() => {
    if (!d || !loc.hash) return;
    document.getElementById(loc.hash.slice(1))?.scrollIntoView({ block: 'start' });
  }, [d, loc.hash]);

  const prop = (key: string) => <PropagationBadge p={d?.propagation?.bySection[key] ?? 'redeploy'} />;
  const source = d?.source === 's3' ? 'S3 (Admin Center config bucket)' : d?.source === 'file' ? 'local gateway.yaml' : 'not found';
  const pointer = <div className="text-xs text-fg-3">Version history and diff → <Link to="/platform/deployment" className="text-accent">Deployment</Link></div>;

  return (
    <Page>
      <div id="sections" className="scroll-mt-4">
      <Panel icon={Settings} title="By section" subtitle="The gateway.yaml the Admin Center reads, by section" source={`${source} · /config`}
        note={<>Propagation: Live = admin API, immediate · Redeploy = baked into the gateway image · Redeploy (CDK) = gateway stack · MDM = device-resident</>}
        right={<Badge sev="info">read-only</Badge>}>
        <div>
          {c.error ? <Empty title="Configuration unavailable" detail="The /config endpoint did not answer." /> : !d ? <Rows n={8} /> : (
            // CSS columns pack cards top-to-bottom, so a short card never leaves a hole beside a tall one
            <div className="xl:columns-2 gap-4 [&>*]:break-inside-avoid [&>*]:mb-4">
              <Section icon={Globe} kicker="listen" right={prop('listen')}><KV rows={[['public_url', d.listen.public_url ? <Mono className="break-all">{d.listen.public_url}</Mono> : null], ['port', d.listen.port], ['trusted_proxies', d.listen.trusted_proxies?.join(', ')]]} /></Section>
              <Section icon={KeyRound} kicker="oidc" right={<><EnforcementBadge e="server" />{prop('oidc')}</>}><KV rows={scalarRows(d.oidc)} /><RawJson value={d.oidc} /></Section>
              <Section icon={Database} kicker="session · store" right={prop('session')}><KV rows={[['ttl_hours', d.session.ttl_hours], ['jwt_secret entries', d.session.jwt_secret_entries], ['postgres host', d.store.host ? <Mono>{d.store.host}</Mono> : null], ['database', d.store.database], ['sslmode', d.store.sslmode], ['max_connections', d.store.max_connections ?? 'default 5']]} /></Section>
              <Section icon={Cloud} kicker="upstreams" right={prop('upstreams')}>
                {d.upstreams.length ? <KV rows={d.upstreams.map((u, i) => [`#${i}${u.name ? ` ${String(u.name)}` : ''}`, <span className="flex flex-wrap gap-1">{Object.entries(u).filter(([k, v]) => k !== 'name' && isScalar(v) && v != null).map(([k, v]) => <Badge key={k} sev="off" mono>{`${k}: ${String(v)}`}</Badge>)}</span>])} /> : <span className="text-xs text-fg-3">none</span>}
                <RawJson value={d.upstreams} />
              </Section>
              <Section icon={Radio} kicker="telemetry" right={prop('telemetry')}>
                <KV rows={[
                  ...d.telemetry.forward_to.map((t, i): [ReactNode, ReactNode] => [`forward_to #${i}`, <span className="flex flex-wrap items-center gap-1.5"><Mono className="break-all">{t.url}</Mono>{(['metrics', 'logs', 'traces'] as const).filter((k) => t[k]).map((k) => <Badge key={k} sev="ok">{k}</Badge>)}</span>]),
                  ...(d.telemetry.forward_to.length ? [] : [['forward_to', <span className="text-fg-3">empty</span>] as [ReactNode, ReactNode]]),
                  ['resource_attributes', Object.keys(d.telemetry.resource_attributes ?? {}).length ? `${Object.keys(d.telemetry.resource_attributes ?? {}).length} keys` : <span className="text-fg-3">none</span>],
                ]} />
                <RawJson value={d.telemetry} />
              </Section>
              <Section icon={Network} kicker="access_control" right={<><EnforcementBadge e="server" />{prop('access_control')}</>}><KV rows={[['allow_cidrs', d.accessControl.allow_cidrs.join(', ') || 'empty'], ['deny_cidrs', d.accessControl.deny_cidrs.join(', ') || 'empty']]} /></Section>
              <Section icon={KeySquare} kicker="admin · enforcement · pricing · limits" right={prop('admin')} className="xl:col-span-2">
                <KV rows={[['admin', <StateChip state={d.admin.enabled} onLabel="Enabled" offLabel="Disabled" />], ['fail_closed_on_error', <StateChip state={d.enforcement.fail_closed_on_error} />], ['pricing', d.pricing ? JSON.stringify(d.pricing) : 'list price'], ['limits', asText(d.limits, 'defaults')], ['timeouts', asText(d.timeouts, 'defaults')], ['rate_limits', asText(d.rateLimits, 'defaults (30/10 per 10 min)')], ['load_test_mode', d.loadTestMode ? <Badge sev="bad">ON</Badge> : <StateChip state={false} />]]} />
              </Section>
            </div>
          )}
        </div>
        <div className="mt-3">{pointer}</div>
      </Panel>
      </div>

      <details id="yaml" className="panel group scroll-mt-4" open={loc.hash === '#yaml'}>
        <summary className="cursor-pointer select-none list-none flex items-center gap-2.5 px-4 py-3">
          <IconTile icon={FileCode2} /><span className="text-sm font-semibold text-fg">gateway.yaml (redacted)</span><span className="text-xs text-fg-3">secrets replaced, copy-ready</span>
          <ChevronRight size={14} className="ml-auto text-fg-3 transition-transform group-open:rotate-90" aria-hidden />
        </summary>
        <div className="px-4 pb-4">{!d ? <Rows n={4} /> : <Code text={d.rawRedactedYaml || '# no config loaded'} maxH={720} />}</div>
      </details>

      <div id="console" className="scroll-mt-4">
        <Panel icon={Settings} title="Admin Center" subtitle="Where the Admin Center runs and what it reads" source="/meta">
          <KV rows={[['Account', meta.data?.account], ['Region', meta.data?.region], ['Gateway stack', meta.data?.stackName], ['Public URL', meta.data?.gatewayPublicUrl ? <Mono className="break-all">{meta.data.gatewayPublicUrl}</Mono> : null], ['Gateway version (pin)', meta.data?.gatewayVersion], ['Task definition', meta.data?.taskDefinition ? <Mono>{meta.data.taskDefinition.split('/').pop() ?? ''}</Mono> : null], ['Config source', meta.data?.configSource], ['Mode', <Badge sev="info">{meta.data?.editMode === 'local' ? 'local editing' : meta.data?.editMode === 'managed' ? 'managed editing (drafts and publish in S3)' : 'read-only config · people management by the admin'}</Badge>]]} />
        </Panel>
      </div>
    </Page>
  );
}
