import { useApi } from '@/lib/api';
import { Badge, Skeleton } from '@/components/ui';
import { CollapsibleCode } from '@/components/settings';

/** Whether /managed/settings serves the policy to Claude Desktop sessions (Cowork), per gateway version. */
export interface DesktopSessions { served: boolean; reason: 'all_clients' | 'serve_to_desktop' | 'code_block' | 'withheld' | 'opted_out'; gatewayVersion: string | null }
export interface PreviewResp {
  optedIn?: boolean; body: unknown;
  /** The model list follows rules (aliases, wildcards, a match mode) the console doesn't evaluate exactly. */
  approximate?: boolean;
  gatewayVersion?: string | null;
  desktopSessions?: DesktopSessions;
  /** Present during an upgrade: what the next build's gateway version will do. */
  nextBuild?: { gatewayVersion: string; desktopSessions: DesktopSessions };
}
/** Same query key everywhere (Policy #telemetry reads the Claude Code env from it). */
export const usePreview = (i: number, kind: 'desktop' | 'code') =>
  useApi<PreviewResp>(`/policies/${i}/${kind === 'desktop' ? 'desktop-preview' : 'claude-code-preview'}`, undefined, { ranged: false });

const TITLE = { desktop: 'Desktop bootstrap', code: 'Claude Code managed settings' } as const;
const PATH = { desktop: '/user/bootstrap', code: '/managed/settings' } as const;
const NOTE = {
  desktop: 'Served to Claude Desktop at sign-in.',
  code: 'Applied at the managed tier, above user and project settings.',
} as const;

/** Derived /user/bootstrap (desktop) or /managed/settings (code) payload as a collapsible, copyable code block. */
export function Preview({ i, kind, defaultOpen }: { i: number; kind: 'desktop' | 'code'; defaultOpen?: boolean }) {
  const q = usePreview(i, kind);
  const badge = <span title="Computed from the saved config per the gateway docs; the Admin Center cannot fetch the live response without a user token."><Badge sev="info">derived</Badge></span>;
  const title = <>{TITLE[kind]} <span className="font-mono text-fg-3 font-normal">{PATH[kind]}</span></>;
  if (q.error) return <CollapsibleCode title={title} badge={badge} note="Preview unavailable" body={<div className="text-xs text-fg-3">The API could not derive this payload.</div>} />;
  if (!q.data) return <Skeleton h={36} />;
  if (kind === 'desktop' && q.data.optedIn === false) {
    return <CollapsibleCode title={title} badge={badge} note="Not opted in: no desktop: block, so /user/bootstrap returns 404" body={<div className="text-xs text-fg-3">Desktop keeps its own defaults for users of this policy.</div>} />;
  }
  const note = kind === 'desktop' && q.data.approximate ? `${NOTE.desktop} Model list approximate: the policy's model rules use aliases or a match mode.` : NOTE[kind];
  return (
    <div className="space-y-1.5">
      <CollapsibleCode title={title} badge={badge} note={note} value={q.data.body} defaultOpen={defaultOpen} lazy />
      {kind === 'code' && q.data.desktopSessions && <DesktopSessionsLine now={q.data.desktopSessions} next={q.data.nextBuild} />}
    </div>
  );
}

const SERVED_BY: Record<DesktopSessions['reason'], string> = {
  all_clients: 'every signed-in client gets it', serve_to_desktop: 'serve_to_desktop is on', code_block: 'the settings are under code:', withheld: '', opted_out: '',
};
/** One line under the Claude Code block: do Claude Desktop sessions (Cowork) get these settings? */
function DesktopSessionsLine({ now, next }: { now: DesktopSessions; next?: PreviewResp['nextBuild'] }) {
  const line = (d: DesktopSessions) => (d.served
    ? <><Badge sev="ok">Sent</Badge><span className="text-fg-2">{SERVED_BY[d.reason]}</span></>
    : <><Badge sev="warn">Not sent</Badge><span className="text-fg-2">they get 404 from /managed/settings{d.reason === 'opted_out' ? ' (serve_to_desktop is off)' : ''}</span><span className="text-fg-3">Fix: turn on <span className="font-mono">serve_to_desktop</span></span></>);
  const changes = next && next.desktopSessions.served !== now.served;
  return (
    <div className="rounded-ctl border border-line px-3 py-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1"><span className="font-medium text-fg">Claude Desktop Cowork</span>{line(now)}</div>
      {changes && <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1"><span className="text-fg-3">From gateway {next.gatewayVersion}:</span>{line(next.desktopSessions)}</div>}
    </div>
  );
}
