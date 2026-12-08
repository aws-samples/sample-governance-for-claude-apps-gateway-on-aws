// Where an insight would be, when it can't show yet: which native setting it needs, in what
// state that setting is (off, saved but not deployed, waiting for clients), and the one thing to do next. The admin
// gets a link to the switch; a viewer is told who can turn it on.
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { CircleDashed, Clock, Rocket, ToggleLeft } from 'lucide-react';
import { useIsAdmin } from '@/lib/access';
import { INSIGHT_LABEL, INSIGHT_SETTINGS, insightReadiness, useInsightStatus, type InsightId, type InsightSettingId } from '@/lib/insights';
import { Skeleton, cn } from '@/components/ui';
import { keepRange } from '@/shell/nav';
import { ago, fmtDateTime } from '@/lib/format';

const labelOf = (id: InsightSettingId) => INSIGHT_SETTINGS.find((s) => s.id === id)?.label ?? id;

/** null when the insight is ready (with data or waiting for it); otherwise the callout. */
export function NeedsSetting({ insight, compact, className }: { insight: InsightId; compact?: boolean; className?: string }) {
  const st = useInsightStatus();
  const admin = useIsAdmin();
  const { search } = useLocation();
  if (st.isLoading) return compact ? null : <Skeleton h={44} />;
  if (!st.data) return null;
  const r = insightReadiness(st.data, insight);
  if (r.ready) return null;
  const what = INSIGHT_LABEL[insight];
  const link = (anchor: string, text: string) => <Link to={keepRange(`/platform/insights${anchor}`, search)} className="font-medium text-accent whitespace-nowrap">{text} →</Link>;
  let icon = ToggleLeft, title: ReactNode, detail: ReactNode, action: ReactNode = null;
  if (r.reason === 'storage') {
    icon = CircleDashed;
    title = `${what}: needs the client-events log`;
    detail = 'The gateway stack has to be deployed once with the client-events pipeline before anything can be stored.';
    action = admin ? link('', 'What to do') : null;
  } else if (r.reason === 'saved') {
    icon = Rocket;
    title = `${labelOf(r.setting!)} is saved but not running`;
    detail = 'Build and deploy the saved config version to start collecting.';
    action = admin ? <Link to={keepRange('/platform/deployment', search)} className="font-medium text-accent whitespace-nowrap">Deployment →</Link> : null;
  } else {
    const missing = st.data.insights[insight].missing.map(labelOf);
    title = `${what}: needs ${missing.join(' and ')}`;
    detail = admin ? 'Off now. Turning it on changes the gateway config, so it goes through the usual check, save and deploy.' : 'Off now. The admin can turn it on in Platform › Insights.';
    action = admin ? link(`#${r.setting}`, 'Turn on') : null;
  }
  const Icon = icon;
  if (compact) {
    return (
      <p className={cn('flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-fg-3', className)}>
        <Icon size={12} aria-hidden className="shrink-0" /><span className="text-fg-2">{title}.</span>{action}
      </p>
    );
  }
  return (
    <div role="note" className={cn('flex items-start gap-2.5 rounded-ctl border border-dashed border-line-strong px-4 py-3 text-sm', className)}>
      <Icon size={14} className="mt-0.5 shrink-0 text-fg-3" aria-hidden />
      <div className="min-w-0 flex-1"><div className="font-medium text-fg-2">{title}</div><div className="mt-0.5 text-xs text-fg-3">{detail}</div></div>
      {action && <div className="shrink-0 self-center">{action}</div>}
    </div>
  );
}

/** The quiet line under an insight that is on but has nothing from anyone yet. */
export function WaitingNote({ insight, className }: { insight: InsightId; className?: string }) {
  const st = useInsightStatus();
  if (!st.data) return null;
  const r = insightReadiness(st.data, insight);
  if (!r.ready || r.reason !== 'waiting' || !r.setting) return null;
  const since = st.data.settings[r.setting].since;
  const info = INSIGHT_SETTINGS.find((s) => s.id === r.setting);
  return (
    <p className={cn('flex items-center gap-1.5 text-xs text-fg-3', className)}>
      <Clock size={12} aria-hidden />
      {labelOf(r.setting)} is on{since ? <> since <span title={fmtDateTime(since)}>{ago(since)}</span></> : ''}; nothing has arrived yet. It reaches {info?.reaches}.
    </p>
  );
}
