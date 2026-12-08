import { Link, useLocation } from 'react-router-dom';
import { Badge, EnforcementBadge, KV, StateChip } from '@/components/ui';
import { modelColor } from '@/lib/colors';
import { keepRange } from '@/shell/nav';
import type { ModelEntry, Policy } from '@shared/types';
import { matchRule, policyModels, policyTitle } from './summary';

/** Colour dot + catalog label (id in the tooltip); ★ marks the policy's default (first) model. */
export function ModelChip({ id, label, isDefault }: { id: string; label?: string | null; isDefault?: boolean }) {
  return (
    <span title={isDefault ? `${id} · default (first) model for this policy` : id}>
      <Badge sev={isDefault ? 'warn' : 'off'}>
        <span className="inline-block h-2 w-2 rounded-full mr-1.5 align-middle" style={{ background: modelColor(id) }} aria-hidden />{isDefault && '★ '}{label || id}
      </Badge>
    </span>
  );
}

/** Compact policy summary (Person #policy): match rule, offered models, Desktop opt-in and a link to the policy page. */
export function PolicyCard({ policy: p, models }: { policy: Policy; models?: ModelEntry[] }) {
  const { search } = useLocation();
  const ids = policyModels(p);
  const label = (id: string) => models?.find((m) => m.id === id)?.label;
  const enforced = p.effective.cli.enforceAvailableModels;
  return (
    <div className="space-y-3">
      <div className="grid gap-x-8 gap-y-1.5 md:grid-cols-2">
      <KV rows={[
        ['Policy', <span className="inline-flex items-center gap-2"><Badge sev="info" mono>#{p.index}</Badge>{policyTitle(p)}</span>],
        ['Match rule', <span className="font-mono text-xs">{matchRule(p)}</span>],
        ['Claude Desktop', <StateChip state={!!p.effective.desktop} onLabel="Opted in" offLabel="Not opted in" />],
      ]} />
      <KV rows={[
        ['Models', ids.length ? <span className="flex flex-wrap gap-1">{ids.map((x, i) => <ModelChip key={x} id={x} label={label(x)} isDefault={i === 0} />)}</span> : <span className="text-fg-3">All catalog models (no list set)</span>],
        ['Reject other models', <span className="inline-flex flex-wrap items-center gap-1.5"><StateChip state={enforced === true ? 'enforced' : enforced === false ? false : 'default'} offLabel="Not enforced" /><EnforcementBadge e="server" /></span>],
      ]} />
      </div>
      <Link to={keepRange(`/access/policies/${p.index}`, search)} className="inline-block text-sm text-accent">Open policy #{p.index} →</Link>
    </div>
  );
}
