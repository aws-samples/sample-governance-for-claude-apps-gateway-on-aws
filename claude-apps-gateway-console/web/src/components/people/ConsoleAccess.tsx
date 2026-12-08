// Console access for one person: "No access" / "View only". The admin changes it here; everyone else sees it.
// Admin itself isn't on offer: it's set when the console is deployed (CONSOLE_ADMIN_EMAIL).
import { useState } from 'react';
import { Eye, ShieldCheck } from 'lucide-react';
import { Badge, cn } from '@/components/ui';
import { ROLE_LABEL, useMe, useSetConsoleAccess, type Role } from '@/lib/access';
import { useOnboarding } from '@/lib/onboarding';
import { draftErrorMessage } from '@/lib/drafts';
import type { UserRow } from '@/lib/api';

/** Small chip for headers and table rows; nothing for people without console access. */
export function ConsoleRoleBadge({ role }: { role: Role | null | undefined }) {
  if (!role) return null;
  const I = role === 'admin' ? ShieldCheck : Eye;
  return <Badge sev={role === 'admin' ? 'info' : 'off'} className="inline-flex items-center gap-1"><I size={11} aria-hidden />{role === 'admin' ? 'Admin' : 'Viewer'}</Badge>;
}

export function ConsoleAccess({ user }: { user: UserRow }) {
  const me = useMe();
  const ob = useOnboarding();
  const set = useSetConsoleAccess();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const role = user.console ?? null;
  const stray = role === 'viewer' && user.groups.includes(me.adminGroup);

  if (role === 'admin') return <span className="inline-flex items-center gap-2"><ConsoleRoleBadge role="admin" /><span className="text-sm text-fg-3">Set when the Admin Center is deployed</span></span>;
  const canManage = me.role === 'admin' && !!ob.data?.writable;
  const label = role ? ROLE_LABEL[role] : 'No access';
  if (!canManage) return <span className="text-sm text-fg">{label}{stray && <span className="text-fg-3"> · in the admin group, but not the deploy's admin</span>}</span>;

  const choose = async (next: 'none' | 'viewer') => {
    if ((next === 'viewer') === (role === 'viewer') && !stray) return;
    setBusy(true); setError(null);
    try { await set(user.username, next); } catch (e) { setError(draftErrorMessage(e)); } finally { setBusy(false); }
  };
  const opts: Array<{ id: 'none' | 'viewer'; label: string }> = [{ id: 'none', label: 'No access' }, { id: 'viewer', label: 'View only' }];
  const current = role === 'viewer' ? 'viewer' : 'none';
  return (
    <span className="inline-flex flex-col gap-1">
      <span role="radiogroup" aria-label={`Admin Center access for ${user.email ?? user.sub}`} aria-busy={busy} className="inline-flex w-fit rounded-ctl border border-line bg-panel-2/60 p-0.5">
        {opts.map((o) => {
          const on = current === o.id;
          return (
            <button key={o.id} type="button" role="radio" aria-checked={on} disabled={busy} onClick={() => choose(o.id)}
              className={cn('h-7 rounded-[5px] px-2.5 text-sm transition-colors disabled:opacity-60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent',
                on ? 'bg-panel font-medium text-fg shadow-card ring-1 ring-line' : 'text-fg-2 hover:text-fg')}>{o.label}</button>
          );
        })}
      </span>
      {stray && <span className="text-xs text-fg-3">In the admin group, but not the deploy's admin, so this person only has view access. No access removes them from it.</span>}
      {error && <span role="alert" className="text-xs text-bad">{error}</span>}
    </span>
  );
}
