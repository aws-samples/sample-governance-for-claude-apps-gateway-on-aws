import { useMemo } from 'react';
import { isEditMode } from '@/lib/drafts';
import { Link, useLocation } from 'react-router-dom';
import { ArrowUpDown, Info, Plus } from 'lucide-react';
import { BTN, DraftsPanel, ImportButton, PRIMARY, useStartDraft } from '@/components/policy/edit/DraftsPanel';
import { startNew, startReorder } from '@/components/policy/edit/start';
import { useApi, useUsers, type ConfigResp, type GroupMatch, type UsersResp } from '@/lib/api';
import { Badge, Panel, Provenance, Rows, Unavailable, cn } from '@/components/ui';
import { Fill, Scroll } from '@/components/layout';
import { Page } from '@/components/page';
import { changesFromBase, matchRule, policyTitle } from '@/components/policy';
import { keepRange } from '@/shell/nav';
import type { Meta, Policy } from '@shared/types';
import { useIsAdmin } from '@/lib/access';

const NOTE = (
  <>
    The gateway checks group policies top to bottom and picks the first match, then layers it on the <span className="font-mono">match: {'{}'}</span> base.
    Anyone who matches no group policy gets the base alone. Group policies list only what they change; everything else is inherited.
    Policy changes are baked into the gateway image, so they need a redeploy.
  </>
);

/** Setup callout: group policies can only match when the gateway can read the user's groups from the id_token. */
function GroupsSetup({ mode, claim, cognitoGroups }: { mode: GroupMatch | undefined; claim: string | null; cognitoGroups: number | null }) {
  const { search } = useLocation();
  if (mode !== 'none' && mode !== 'unknown') return null;
  const none = mode === 'none';
  return (
    <div role="status" className={cn('rounded-card border px-4 py-3 flex gap-3', none ? 'border-line border-l-[3px] border-l-accent bg-panel' : 'border-line bg-panel')}>
      <Info size={16} className="text-accent shrink-0 mt-0.5" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="text-sm font-semibold text-fg">
          {none
            ? <>Group policies can&apos;t match anyone yet: Cognito sends <span className="font-mono">cognito:groups</span>, the gateway reads <span className="font-mono">{claim ?? 'groups'}</span></>
            : <>The Admin Center can&apos;t see the <span className="font-mono">{claim ?? 'groups'}</span> claim, so group-policy head counts are unknown</>}
        </div>
        <p className="text-sm text-fg-2 leading-relaxed">
          {none ? (
            <>
              With <span className="font-mono">oidc.groups_claim</span> {claim ? <>set to <span className="font-mono">{claim}</span></> : 'unset'}, the gateway reads the{' '}
              <span className="font-mono">{claim ?? 'groups'}</span> claim, which Cognito ID tokens don&apos;t carry, so everyone resolves to the base.
              Set <span className="font-mono">oidc.groups_claim: cognito:groups</span> first. That value is untested with this gateway, so verify it with one user before relying on it.
            </>
          ) : (
            <>Groups come from your identity provider&apos;s token, which the Admin Center doesn&apos;t receive. The base count is exact only for people who match no group policy.</>
          )}
          {cognitoGroups != null && none && <> Cognito groups visible to the Admin Center: <span className="tabular-nums font-medium text-fg">{cognitoGroups}</span>.</>}
        </p>
      </div>
      <Link to={keepRange('/access/sign-in', search)} className="shrink-0 self-start text-sm text-accent whitespace-nowrap">Set up on Sign-in →</Link>
    </div>
  );
}

/** People on a policy, honest about what the console can know (see groupMatchMode in api/src/routes/users.ts). */
function peopleFor(p: Policy, users: UsersResp | undefined, failed: boolean, counts: Map<number, number>): { n: React.ReactNode; note?: string } {
  if (!users) return { n: failed ? <span className="text-fg-3">unavailable</span> : <span className="text-fg-3">…</span> };
  const n = counts.get(p.index) ?? 0;
  const isGroup = !!p.match.groups?.length;
  if (isGroup && users.groupMatch === 'none') return { n: 0, note: `no one carries the ${users.groupsClaim ?? 'groups'} claim` };
  if (isGroup && users.groupMatch === 'unknown') return { n: <span className="text-fg-3">unknown</span>, note: "the Admin Center can't see that claim" };
  if (p.isCatchAll && users.groupMatch === 'unknown') return { n: `at most ${n}` };
  return { n };
}

/** Policies: the base everyone inherits, then who gets which policy, in the gateway's evaluation order. */
export function Policies() {
  const { search } = useLocation();
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: 300_000 });
  const users = useUsers();
  const metaQ = useApi<Meta>('/meta', undefined, { ranged: false });
  const start = useStartDraft();
  const admin = useIsAdmin();
  const d = c.data;
  const policies = d?.policies ?? [];
  const base = policies.find((p) => p.isCatchAll) ?? null;
  const groupPolicies = policies.filter((p) => !p.isCatchAll);
  const baseNotLast = !!base && groupPolicies.some((p) => p.index > base.index);
  const counts = useMemo(() => {
    const m = new Map<number, number>();
    for (const u of users.data?.users ?? []) if (u.policyIndex != null) m.set(u.policyIndex, (m.get(u.policyIndex) ?? 0) + 1);
    return m;
  }, [users.data]);
  const href = (p: Policy) => keepRange(`/access/policies/${p.index}`, search);
  const unmatched = users.data ? users.data.users.filter((u) => u.policyIndex == null).length : null;

  if (c.error) return <Page><Unavailable title="Configuration unavailable" message="The saved gateway.yaml could not be read, so the policy list is empty." /></Page>;
  if (!d) return <Page><Panel><Rows n={6} /></Panel></Page>;

  const meta = metaQ.data;
  const ordered = base ? [...groupPolicies, base] : groupPolicies;
  const editable = isEditMode(meta?.editMode) && admin;
  const actions = editable ? (
    <>
      {start.err && <span role="alert" className="text-xs text-bad">{start.err}</span>}
      <ImportButton />
      <button type="button" className={BTN} disabled={!!start.busy || groupPolicies.length < 2} title={groupPolicies.length < 2 ? 'Needs two or more group policies' : undefined} onClick={() => start.run('reorder', startReorder, 'order')}><ArrowUpDown size={13} aria-hidden /> Reorder</button>
      <button type="button" className={PRIMARY} disabled={!!start.busy} onClick={() => start.run('new', startNew, 'basics')}><Plus size={14} aria-hidden /> New group policy</button>
    </>
  ) : undefined;
  return (
    <Page actions={actions}>
      {editable && <DraftsPanel />}
      <GroupsSetup mode={users.data?.groupMatch} claim={users.data?.groupsClaim ?? null} cognitoGroups={users.data ? users.data.groups.length : null} />
      {baseNotLast && (
        <div role="alert" className="rounded-card border border-line border-l-[3px] border-l-bad bg-panel px-4 py-2.5 text-sm text-fg-2">
          <span className="font-semibold text-bad">The base isn&apos;t last.</span> It matches everyone, so the policies listed after it in gateway.yaml can never be selected. Move them above it.
        </div>
      )}
      {!base && (
        <div role="status" className="rounded-card border border-line border-l-[3px] border-l-warn bg-panel px-4 py-2.5 text-sm text-fg-2">
          <span className="font-semibold text-fg">No <span className="font-mono">match: {'{}'}</span> base.</span>{' '}
          People who match no policy get every catalog model and no managed settings, and Desktop gets 404 (<span className="font-mono">no_policy_matched</span>) from /user/bootstrap.
          {unmatched != null && <> {unmatched} {unmatched === 1 ? 'person matches' : 'people match'} no policy today.</>}
        </div>
      )}
      <Fill mode="max">
      <Panel pad={false} title="Who gets which policy" subtitle="Checked top to bottom; the first match wins" right={<Provenance source="gateway.yaml managed.policies" note={NOTE} />}>
        <Scroll x label="Policies in evaluation order">
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 bg-panel">
            <tr className="border-y border-line bg-panel-2/60 text-left text-xs text-fg-3">
              <th scope="col" className="px-4 py-2 font-medium w-[80px]">Order</th>
              <th scope="col" className="px-2 py-2 font-medium">Policy</th>
              <th scope="col" className="px-2 py-2 font-medium">Matches</th>
              <th scope="col" className="px-2 py-2 font-medium">Changes from base</th>
              <th scope="col" className="px-4 py-2 font-medium">People</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line/60">
            {groupPolicies.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-3 text-xs text-fg-3">
                <span className="font-medium text-fg-2">No group policies yet.</span> Everyone gets the base. A group policy matches on <span className="font-mono">groups</span> or <span className="font-mono">email_domain</span> and lists only what it changes.
              </td></tr>
            )}
            {ordered.map((p) => {
              const isBase = p.isCatchAll;
              const ppl = peopleFor(p, users.data, !!users.error, counts);
              const changes = changesFromBase(p);
              return (
                <tr key={p.index} className={cn('hover:bg-panel-2/50', isBase && 'bg-panel-2/30')}>
                  <td className="px-4 py-2.5 align-top">{isBase ? <Badge sev="off" mono>last</Badge> : <Badge sev="info" mono>{groupPolicies.indexOf(p) + 1}</Badge>}</td>
                  <td className="px-2 py-2.5 align-top"><Link to={href(p)} className="font-semibold text-fg hover:text-accent">{policyTitle(p)}</Link></td>
                  <td className="px-2 py-2.5 align-top font-mono text-xs text-fg-2">{isBase ? 'match: {}' : matchRule(p)}</td>
                  <td className="px-2 py-2.5 align-top text-fg-2">{isBase ? <span className="text-fg-3">the layer every policy inherits</span> : changes.length ? changes.join(' · ') : <span className="text-fg-3">nothing; same as base</span>}</td>
                  <td className="px-4 py-2.5 align-top tabular-nums">{ppl.n}{ppl.note && <div className="text-xs text-fg-3">{ppl.note}</div>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </Scroll>
        <div className="shrink-0 border-t border-line px-4 py-2.5 text-xs text-fg-3">
          Rows open the policy. Order lives in <span className="font-mono">managed.policies</span>; the base must stay last or the policies after it can never match.
        </div>
      </Panel>
      </Fill>
    </Page>
  );
}
