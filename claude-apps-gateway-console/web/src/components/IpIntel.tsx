// "Who is this IP": the network that owns it (registry RDAP), its reverse DNS name, whether it's an AWS
// address, and what it did in the selected range (WAF requests and gateway events). Shown in the detail
// sheets of both Logs views.
import { Link, useLocation } from 'react-router-dom';
import { CheckCircle2 } from 'lucide-react';
import { Badge, KV, Mono, Skeleton } from '@/components/ui';
import { ACTION_LABEL, countryName, ruleLabel, useIpIntel } from '@/lib/edge';
import { fmtDateTime } from '@/lib/format';
import { keepRange } from '@/shell/nav';

const list = (xs: Array<{ v: string; n: number }> | undefined, fmt: (v: string) => string = (v) => v) =>
  xs?.length ? <span className="flex flex-wrap gap-1">{xs.map((x) => <Badge key={x.v} sev="off">{fmt(x.v)} · {x.n}</Badge>)}</span> : null;

export function IpIntel({ ip, link }: { ip: string; link: 'edge' | 'gateway' }) {
  const q = useIpIntel(ip);
  const { search } = useLocation();
  const d = q.data;
  const owner = d && !('error' in d.owner) ? d.owner : null;
  const other = link === 'edge'
    ? { to: `/activity/logs?source=edge&ip=${encodeURIComponent(ip)}`, label: 'Edge requests from this IP →' }
    : { to: `/activity/logs?ip=${encodeURIComponent(ip)}`, label: 'Gateway events from this IP →' };
  return (
    <section aria-label={`About ${ip}`} className="rounded-ctl border border-line p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-fg">Who is <span className="font-mono">{ip}</span></h3>
        <Link to={keepRange(other.to, search)} className="text-sm text-accent">{other.label}</Link>
      </div>
      {q.isLoading ? <div className="space-y-2">{[70, 55, 80, 45].map((w) => <Skeleton key={w} h={14} w={`${w}%`} />)}</div>
        : q.error || !d ? <p className="text-sm text-fg-3">The IP lookup is unavailable right now.</p> : (
          <div className="space-y-3">
            <KV rows={[
              ['Network owner', owner ? <span>{owner.org ?? owner.name ?? '—'}{owner.name && owner.org && owner.name !== owner.org && <span className="text-fg-3"> · {owner.name}</span>}</span> : <span className="text-fg-3">{'error' in d.owner ? `Registry lookup failed (${d.owner.error})` : '—'}</span>],
              ['Address block', owner?.range ? <Mono>{owner.range}</Mono> : null],
              ['Registered in', owner?.country ? `${countryName(owner.country)} (${owner.country})` : null],
              ['Cloud', d.aws ? <span>AWS {d.aws.service === 'AMAZON' ? '' : d.aws.service} · {d.aws.region}</span> : null],
              ['Reverse DNS', d.reverseDns.name ? <span className="inline-flex items-center gap-1"><Mono>{d.reverseDns.name.replace(/\.$/, '')}</Mono>{d.reverseDns.confirmed && <span className="inline-flex items-center gap-0.5 text-xs text-ok" title="The name resolves back to this IP, so it isn't spoofed"><CheckCircle2 size={12} aria-hidden /> confirmed</span>}</span> : <span className="text-fg-3">none</span>],
              ['Abuse contact', owner?.abuse ? <Mono copy>{owner.abuse}</Mono> : null],
            ]} />
            {d.traffic && d.traffic.requests > 0 && (
              <KV rows={[
                ['Requests', <span>{d.traffic.requests.toLocaleString()} <span className="text-fg-3">· {fmtDateTime(d.traffic.first)} → {fmtDateTime(d.traffic.last)}</span></span>],
                ['From', list(d.traffic.countries, (v) => (v === '—' ? 'Unknown' : `${countryName(v)}`))],
                ['Tools', list(d.traffic.tools)],
                ['WAF', list(d.traffic.actions, (v) => ACTION_LABEL[v] ?? v)],
                ['Rules matched', list(d.traffic.rules, ruleLabel)],
                ['Signed in', d.traffic.signedIn ? 'Sent a token on some requests' : 'Never sent a token'],
                ['Top paths', d.traffic.paths.length ? <span className="flex flex-wrap gap-1">{d.traffic.paths.slice(0, 8).map((p) => <Badge key={p.v} sev="off" mono>{p.v} · {p.n}</Badge>)}</span> : null],
              ]} />
            )}
            {d.traffic?.uas.length ? (
              <div>
                <div className="kicker mb-1">User agents</div>
                <ul className="space-y-1">{d.traffic.uas.map((u) => <li key={u.v} className="break-all font-mono text-xs text-fg-2">{u.v} <span className="text-fg-3">· {u.n}</span></li>)}</ul>
              </div>
            ) : null}
            {d.gateway?.length ? (
              <div>
                <div className="kicker mb-1">Gateway events</div>
                <span className="flex flex-wrap gap-1">{d.gateway.map((g) => <Badge key={g.evt} sev={g.evt.endsWith('denied') ? 'warn' : 'off'} mono>{g.evt} · {g.n}</Badge>)}</span>
              </div>
            ) : null}
            <p className="text-xs text-fg-3">Owner from the regional internet registry (RDAP). Country is the WAF&apos;s geo lookup of the address. User agents are what the client claims.</p>
          </div>
        )}
    </section>
  );
}
