// Overview › Cap requests: how many requests wait, the
// oldest, and the last 7 days of decisions. Shown only when the API serves spend cap requests.
import { Link } from 'react-router-dom';
import { Inbox } from 'lucide-react';
import { Panel } from './ui';
import type { SpendRequestsBlock } from '@/lib/quota';

const ago = (iso: string) => { const h = Math.max(0, (Date.now() - Date.parse(iso)) / 3_600_000); return h < 1 ? 'under an hour' : h < 48 ? `${Math.round(h)} hours` : `${Math.round(h / 24)} days`; };

export function SpendRequestsPanel({ b }: { b: SpendRequestsBlock }) {
  return (
    <Panel icon={Inbox} title="Cap requests" source="Admin Center requests database" right={<Link to="/spend/requests" className="text-accent">Open the queue</Link>}>
      {b.error ? <p className="text-sm text-fg-3">Unavailable: {b.error}</p> : (
        <div className="flex flex-wrap items-end gap-x-8 gap-y-3 pt-1">
          <Link to="/spend/requests" className="group">
            <div className="text-3xl font-semibold tabular-nums text-fg group-hover:text-accent">{b.pending}</div>
            <div className="text-sm text-fg-2">waiting{b.oldestPendingAt ? `, oldest ${ago(b.oldestPendingAt)}` : ''}</div>
          </Link>
          <div className="text-sm text-fg-2"><span className="tabular-nums font-medium text-fg">{b.decided7d.approved}</span> approved · <span className="tabular-nums font-medium text-fg">{b.decided7d.autoApproved}</span> automatically · <span className="tabular-nums font-medium text-fg">{b.decided7d.denied}</span> denied <span className="text-fg-3">in 7 days</span></div>
        </div>
      )}
    </Panel>
  );
}
