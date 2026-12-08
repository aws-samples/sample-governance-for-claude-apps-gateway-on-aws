import { useState, type ReactNode } from 'react';
import type { AuditEvent } from '@shared/types';
import { StatusPill, Sheet, Json, KV, Badge, Mono } from './ui';
import { fmtDateTime, fmtMs, fmtTime } from '@/lib/format';
import { Link } from 'react-router-dom';
import { IpIntel } from './IpIntel';

export type Ev = AuditEvent & { explain?: string | null };

/**
 * Derived level (audit lines carry none). Mirrors WARN_EXPR in api/src/core/logs.ts: warn = a refusal event, or a
 * response ≥ 400 other than count_tokens (Bedrock answers that 501 for models that can't count tokens); everything
 * else is info.
 */
export const WARN_EVENTS = ['auth.denied', 'access.denied', 'desktop_bootstrap.denied', 'spend.blocked', 'admin.denied', 'device.deny'];
export const levelOf = (e: Pick<Ev, 'evt' | 'status' | 'path'>): 'info' | 'warn' =>
  WARN_EVENTS.includes(e.evt) || ((e.status ?? 0) >= 400 && e.path !== undefined && e.path !== '/v1/messages/count_tokens') ? 'warn' : 'info';

export const evtSev = (e: string) => (/denied|blocked|\.deny$/.test(e) ? 'bad' : /refresh|mint|serve|load/.test(e) ? 'ok' : 'info') as 'bad' | 'ok' | 'info';
/** The event name; in a narrow column it truncates (full name on hover). */
export function EvtChip({ evt }: { evt: string }) { return <Badge sev={evtSev(evt)} mono className="max-w-full"><span className="truncate" title={evt}>{evt}</span></Badge>; }

export function eventSummary(e: Ev): string {
  if (e.evt === 'inference') return `${e.path ?? ''} ${e.model ?? '(no model)'} → ${e.upstream ?? '—'}`;
  if (e.evt === 'auth.denied') return `${e.reason ?? ''} ${e.path ?? ''}`;
  if (e.evt === 'config.load') return `sha256 ${String(e.sha256 ?? '').slice(0, 12)}…`;
  if (e.evt === 'desktop_bootstrap.serve') return `policy #${e.policy_index ?? 0}`;
  if (e.evt === 'session.mint' || e.evt === 'session.refresh') return `${e.result ?? 'success'}${e.ttl_hours ? ` · ttl ${e.ttl_hours}h` : ''}`;
  if (e.evt === 'device.deny') return `sign-in refused${typeof e.requested_from === 'string' ? ` · requested from ${e.requested_from}` : ''}`;
  return e.result ?? e.reason ?? '';
}

/** Non-audit row (e.g. a deployment) interleaved into the list by timestamp; rendered as one wide cell, no detail sheet. */
export type ExtraRow = { ts: string; node: ReactNode };

/** Compact event list with detail sheet (Overview, People). The full explorer lives on /activity/logs. `extra` rows are merged by ts (desc). */
/** `more`: the API sends at most `limit` events; when the list is that long there may be older ones, so say so and
 *  link to Logs for the rest (a busy person had 300+ events a day in the scale test; the list stopped at 200 silently). */
export function EventList({ events, maxH = 360, extra, more }: { events: Ev[]; maxH?: number; extra?: ExtraRow[]; more?: { limit: number; href: string } }) {
  const [sel, setSel] = useState<Ev | null>(null);
  const rows: Array<{ ts: string; e: Ev; i: number } | { ts: string; x: ExtraRow; i: number }> = extra?.length
    ? [...events.map((e, i) => ({ ts: e.ts, e, i })), ...extra.map((x, i) => ({ ts: x.ts, x, i }))].sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime())
    : events.map((e, i) => ({ ts: e.ts, e, i }));
  return (
    <>
      <div className="overflow-y-auto scroll-shadow rounded-ctl border border-line" style={{ maxHeight: maxH }}>
        {/* Fixed layout, three columns: status rides with the event and the duration with the time, and Detail
            truncates, so the list fits a 360 px card (it ran 30–235 px past its card before). */}
        <table className="tbl table-fixed">
          <thead><tr><th scope="col" className="w-[84px]">Time</th><th scope="col" className="w-[45%]">Event · status</th><th scope="col">Detail</th></tr></thead>
          <tbody>
            {rows.map((r) => 'x' in r ? (
              <tr key={`x-${r.ts}-${r.i}`} className="bg-accent/5">
                <td className="text-fg-3 tabular-nums">{fmtTime(r.ts)}</td>
                <td colSpan={2}>{r.x.node}</td>
              </tr>
            ) : (
              <tr key={(r.e.request_id ?? '') + r.i} className="rowlink" onClick={() => setSel(r.e)}>
                <td className="text-fg-3 tabular-nums">{fmtTime(r.e.ts)}{r.e.ms != null && <span className="block text-xs">{fmtMs(r.e.ms)}</span>}</td>
                <td><span className="inline-flex flex-wrap items-center gap-1"><EvtChip evt={r.e.evt} />{r.e.status != null && <StatusPill status={r.e.status} />}</span></td>
                <td className="truncate text-fg-2" title={eventSummary(r.e)}>{eventSummary(r.e)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {more && events.length >= more.limit && (
        <p className="mt-1.5 text-xs text-fg-3">Newest {more.limit.toLocaleString('en-US')} shown; there may be older ones in this range. <Link to={more.href} className="text-accent">All of them in Logs →</Link></p>
      )}
      <EventSheet ev={sel} onClose={() => setSel(null)} />
    </>
  );
}

export function EventSheet({ ev, onClose }: { ev: Ev | null; onClose: () => void }) {
  return (
    <Sheet open={!!ev} onClose={onClose} title={ev ? <span className="flex items-center gap-2"><EvtChip evt={ev.evt} /><span className="text-fg-3 tabular-nums text-xs">{fmtDateTime(ev.ts)}</span></span> : ''}>
      {ev && (
        <div className="space-y-4">
          {ev.explain && <div className="rounded-ctl bg-accent/10 border border-accent/25 px-3 py-2 text-sm text-fg"><span className="kicker text-accent mr-2">Explain</span>{ev.explain}</div>}
          <KV rows={[
            ['request_id', ev.request_id ? <Mono copy>{ev.request_id}</Mono> : null],
            ['user', ev.email && ev.sub ? <Link className="text-accent" to={`/access/people/${ev.sub}`}>{ev.email}</Link> : ev.email ?? ev.sub ?? null],
            ['sub', ev.sub ? <Mono copy>{ev.sub}</Mono> : null],
            ['client_ip', ev.client_ip ? <Mono copy>{ev.client_ip}</Mono> : null],
            ['path', ev.path ?? null], ['model', ev.model ?? null], ['upstream', ev.upstream ?? null],
            ['upstream request id', typeof ev.upstream_request_id === 'string' ? <Mono copy>{ev.upstream_request_id}</Mono> : null],
            ['requested from', typeof ev.requested_from === 'string' ? <Mono copy>{ev.requested_from}</Mono> : null],
            ['status', ev.status != null ? <StatusPill status={ev.status} /> : null], ['latency', ev.ms != null ? fmtMs(ev.ms) : null],
            ['reason', ev.reason ?? null], ['result', ev.result ?? null],
          ]} />
          {ev.request_id && <Link className="text-sm text-accent" to={`/activity/logs?request_id=${encodeURIComponent(ev.request_id)}`}>Open in log explorer →</Link>}
          {ev.client_ip && <IpIntel ip={ev.client_ip} link="edge" />}
          <div><div className="kicker mb-1">Raw event</div><Json value={Object.fromEntries(Object.entries(ev).filter(([k, v]) => k !== 'explain' && v !== undefined))} /></div>
        </div>
      )}
    </Sheet>
  );
}
