import type { ReactNode } from 'react';
import { Lock } from 'lucide-react';
import { Badge, EnforcementBadge, SettingHint, cn } from '@/components/ui';
import { modelColor } from '@/lib/colors';
import type { ConfigResp } from '@/lib/api';
import type { Severity } from '@shared/types';
import { configPath, controlInfo, type Control, type Origin } from '../controls';

/** a.b.c version compare; null when either side is missing. */
export function versionAtLeast(running: string | null | undefined, min: string): boolean | null {
  if (!running) return null;
  const a = running.split('.').map((x) => parseInt(x, 10) || 0), b = min.split('.').map((x) => parseInt(x, 10) || 0);
  for (let k = 0; k < Math.max(a.length, b.length); k++) { const d = (a[k] ?? 0) - (b[k] ?? 0); if (d) return d > 0; }
  return true;
}

/** DESKTOP / CODE marks; a client the setting doesn't reach is left out. */
export function ClientMarks({ client }: { client: Control['client'] }) {
  const m = (label: string) => <span key={label} className="inline-block rounded border border-line px-1 py-px text-xs font-semibold tracking-wide text-fg-3">{label}</span>;
  return <span className="inline-flex gap-1" aria-label={client === 'both' ? 'Applies to Desktop and Claude Code' : client === 'desktop' ? 'Applies to Claude Desktop' : 'Applies to Claude Code'}>{client !== 'code' && m('DESKTOP')}{client !== 'desktop' && m('CODE')}</span>;
}

export const ORIGIN: Record<Origin, [Severity, string]> = { set: ['off', 'Set here'], overrides: ['info', 'Overrides base'], adds: ['info', 'Adds to base'], inherited: ['off', 'Inherited'] };

/** The configured value, rendered by type: models as dots, booleans as chips, lists as tokens, banner as its text. */
export function Value({ c, v, config }: { c: Control; v: unknown; config: ConfigResp }) {
  if (c.key === 'cli.availableModels' && Array.isArray(v)) {
    if (v.length === 0) return <Badge sev="bad">No models: every request is rejected</Badge>;
    return (
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {(v as string[]).map((id, k) => (
          <span key={id} className="inline-flex items-center gap-1.5" title={id}>
            <span className="h-2 w-2 rounded-full" style={{ background: modelColor(id) }} aria-hidden />
            <span className="text-fg">{config.models.find((m) => m.id === id)?.label ?? id}</span>
            {k === 0 && <Badge sev="info">default</Badge>}
          </span>
        ))}
      </span>
    );
  }
  if (c.key === 'desktop.banner' && v && typeof v === 'object') {
    const b = v as { enabled?: boolean; text?: string };
    return <span className="inline-flex items-center gap-2 min-w-0">{!b.enabled && <Badge sev="off">Off</Badge>}{b.text && <span className="truncate rounded-ctl border border-line bg-panel-2 px-2 py-0.5 text-fg" title={b.text}>{b.text}</span>}</span>;
  }
  if (typeof v === 'boolean') {
    const blockedWhenFalse = c.key === 'desktop.isLocalDevMcpEnabled' || c.key === 'desktop.isDesktopExtensionEnabled';
    if (v) return <Badge sev="ok">{blockedWhenFalse ? 'Allowed' : 'On'}</Badge>;
    return <Badge sev={blockedWhenFalse ? 'bad' : 'off'}>{blockedWhenFalse ? 'Blocked' : 'Off'}</Badge>;
  }
  if (c.key === 'cli.permissions.disableBypassPermissionsMode') return v === 'disable' ? <Badge sev="ok">Blocked</Badge> : <Badge sev="off" mono>{String(v)}</Badge>;
  if (Array.isArray(v)) return <span className="flex flex-wrap gap-1">{v.map((x, k) => <Badge key={k} sev={c.key.endsWith('.deny') || c.key.endsWith('disabledBuiltinTools') ? 'bad' : 'off'} mono>{typeof x === 'string' ? x : JSON.stringify(x)}</Badge>)}</span>;
  if (v && typeof v === 'object') return <span className="font-mono text-xs text-fg-2 break-all">{JSON.stringify(v)}</span>;
  return <Badge sev="off" mono>{String(v)}</Badge>;
}

/** Short text for summaries ("4 models", "Blocked", "Chat"). */
export function shortValue(c: Control, v: unknown, config: ConfigResp): string {
  if (c.key === 'cli.availableModels' && Array.isArray(v)) return v.length ? `${v.length} model${v.length === 1 ? '' : 's'}, ${config.models.find((m) => m.id === v[0])?.label ?? v[0]} default` : 'no models';
  if (typeof v === 'boolean') {
    if (c.row === 'tabs') return v ? c.label : `${c.label} off`;
    if (c.key === 'desktop.isLocalDevMcpEnabled') return v ? 'local MCP allowed' : 'local MCP blocked';
    if (c.key === 'desktop.isDesktopExtensionEnabled') return v ? 'extensions allowed' : 'extensions blocked';
    if (c.key === 'desktop.isDesktopExtensionSignatureRequired') return v ? 'signed extensions only' : 'unsigned extensions allowed';
    return `${c.label.toLowerCase()} ${v ? 'on' : 'off'}`;
  }
  if (c.key === 'desktop.banner') return 'banner';
  if (Array.isArray(v)) return `${c.label.toLowerCase()} (${v.length})`;
  return c.label.toLowerCase();
}

/** The ⓘ popover for a setting: what it does, how it's enforced, its default, its key and a link to the reference. */
export function ControlHint({ c, extra }: { c: Control; extra?: ReactNode }) {
  const info = controlInfo(c);
  return (
    <SettingHint label={c.label}>
      <div className="font-semibold text-fg">{c.label}</div>
      <p>{info.desc}</p>
      <dl className="grid grid-cols-[92px_minmax(0,1fr)] gap-x-2 gap-y-1">
        <dt className="text-fg-3">Applies to</dt><dd>{c.client === 'both' ? 'Desktop and Claude Code' : c.client === 'desktop' ? 'Claude Desktop' : 'Claude Code'}</dd>
        <dt className="text-fg-3">Enforced by</dt><dd className="flex items-center gap-1.5"><EnforcementBadge e={c.enforcement} />{c.enforcement === 'server' ? 'the gateway' : 'the client'}</dd>
        <dt className="text-fg-3">Users</dt><dd>{c.override}{c.asks ? ' · asks each user first' : ''}</dd>
        <dt className="text-fg-3">Group policies</dt><dd>{c.merge === 'union' ? 'add to the base list' : c.merge === 'shallow' ? 'merge key by key' : c.merge === 'restrictive' ? "can't relax the base" : 'replace the base value'}{c.mergeNote ? `; ${c.mergeNote}` : ''}</dd>
        <dt className="text-fg-3">Default</dt><dd>{c.def}</dd>
        <dt className="text-fg-3">Changes</dt><dd>Redeploy · {c.client === 'code' ? 'Claude Code ≤ ~1 h' : c.key === 'desktop.banner' ? 'Desktop ~10 min' : 'Desktop next relaunch'}</dd>
      </dl>
      {extra}
      <div className="font-mono text-xs text-fg-3 break-all">{configPath(c.key)}</div>
      <a href={info.doc} target="_blank" rel="noreferrer" className="inline-block text-accent">Learn more · {info.docLabel} ↗</a>
    </SettingHint>
  );
}

/** One setting row. `value` undefined = Not configured; `locked` = needs a newer gateway. */
export function SettingRowView({ c, value, origin, config, locked, running, showOrigin }: {
  c: Control; value: unknown; origin?: Origin; config: ConfigResp; locked?: boolean; running?: string | null; showOrigin?: boolean;
}) {
  const label = c.row === 'tabs' ? `${c.label} tab` : c.label;
  const unset = value === undefined;
  return (
    <li className={cn('grid grid-cols-[minmax(180px,260px)_minmax(0,1fr)_auto_auto] items-center gap-3 px-4 py-2 text-sm', origin === 'inherited' && 'text-fg-3')}>
      <span className="flex items-center gap-1.5 min-w-0">
        <span className={cn('font-medium', origin === 'inherited' ? 'text-fg-3' : 'text-fg')}>{label}</span>
        <ControlHint c={c} />
      </span>
      <span className="min-w-0 text-sm">
        {locked ? <span className="inline-flex items-center gap-1 text-fg-3"><Lock size={12} aria-hidden /> Needs gateway {c.minGateway}+{running ? ` · running ${running}` : ''}</span>
          : unset ? <span className="text-fg-3">Not configured</span> : <Value c={c} v={value} config={config} />}
      </span>
      <ClientMarks client={c.client} />
      {showOrigin && origin && !unset ? <Badge sev={ORIGIN[origin][0]}>{ORIGIN[origin][1]}</Badge> : <span />}
    </li>
  );
}
