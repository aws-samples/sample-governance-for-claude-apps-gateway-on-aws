import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Apple, CheckCircle2, Download, MonitorSmartphone, Terminal } from 'lucide-react';
import { Badge, CopyBtn, Sheet, cn } from '@/components/ui';
import { draftErrorMessage } from '@/lib/drafts';
import { parseUsd } from '@/lib/caps';
import { CONNECT_FILES, download, invite, linuxJson, macProfile, parseEmails, useOnboarding, windowsReg, type InviteAccess, type InviteResp, type OnboardingContext } from '@/lib/onboarding';

const FIELD = 'rounded-ctl border border-line bg-panel px-2.5 py-1.5 text-sm text-fg outline-none focus:border-accent';
const BTN = 'inline-flex items-center gap-1.5 rounded-ctl border border-line bg-panel px-3 py-1.5 text-sm text-fg hover:bg-panel-2 disabled:opacity-50';
const PRIMARY = 'inline-flex items-center gap-1.5 rounded-ctl bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg disabled:opacity-50';
const OUTCOME: Record<string, ['ok' | 'info' | 'off' | 'bad' | 'warn', string]> = {
  ready: ['info', 'will be invited'], invited: ['ok', 'invited'], partial: ['warn', 'invited, not finished'], exists: ['off', 'already in the pool'],
  invalid: ['bad', 'can\'t invite'], failed: ['bad', 'failed'], not_sent: ['warn', 'not sent'],
};

/** How an invited person gets Claude Desktop onto the gateway. Shown after inviting and from the People page. */
export function ConnectGuide({ ctx }: { ctx: OnboardingContext }) {
  const url = ctx.gateway.bootstrapUrl;
  const host = new URL(ctx.gateway.publicUrl).host;
  const setup = `${location.origin}/connect`;
  return (
    <div className="space-y-4 text-sm">
      <ol className="list-decimal space-y-1.5 pl-5 text-fg-2">
        <li>They get an invitation email with a temporary password{ctx.pool?.inviteValidDays ? `, valid for ${ctx.pool.inviteValidDays} days` : ''}, and a link to the setup page below.</li>
        <li>The setup page detects their computer and gives them one file or command. They install it, then fully quit and reopen Claude Desktop.</li>
        <li>Claude Desktop opens the gateway sign-in. They sign in with their email and the temporary password, and choose a new password.</li>
        <li>Claude Desktop downloads their policy from the gateway: models, tools, tabs and any banner.</li>
      </ol>
      {!ctx.basePolicyServesDesktop && <p className="rounded-ctl border border-line border-l-[3px] border-l-warn bg-panel px-3 py-2 text-fg-2">The base policy has no <span className="font-mono">desktop:</span> block, so Claude Desktop gets 404 for anyone who matches only the base. Turn on "Serve Desktop config" in the base policy first.</p>}
      <div className="rounded-ctl border border-line">
        <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
          <span className="font-medium text-fg">Setup page <span className="font-normal text-fg-3">· public, linked from the invitation</span></span>
          <span className="flex items-center gap-1"><a className="text-sm text-accent underline underline-offset-2" href="/connect" target="_blank" rel="noreferrer">Open</a><CopyBtn text={setup} /></span>
        </div>
        <div className="px-3 py-2 font-mono text-xs break-all text-fg">{setup}</div>
      </div>
      <div className="rounded-ctl border border-line">
        <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
          <span className="font-medium text-fg">Bootstrap URL</span><CopyBtn text={url} />
        </div>
        <div className="px-3 py-2 font-mono text-xs break-all text-fg">{url}</div>
      </div>
      <ul className="divide-y divide-line/60 rounded-ctl border border-line">
        <li className="flex flex-wrap items-center gap-3 px-3 py-2.5">
          <Apple size={16} className="text-fg-3" aria-hidden />
          <div className="min-w-0 flex-1"><div className="font-medium text-fg">macOS</div><div className="text-xs text-fg-3">Double-click the profile, then approve it in System Settings → Profiles. Your MDM can deploy the same file to every Mac.</div></div>
          <button type="button" className={BTN} onClick={() => download(CONNECT_FILES.mac, macProfile(url, host), 'application/x-apple-aspen-config')}><Download size={13} aria-hidden /> .mobileconfig</button>
        </li>
        <li className="flex flex-wrap items-center gap-3 px-3 py-2.5">
          <MonitorSmartphone size={16} className="text-fg-3" aria-hidden />
          <div className="min-w-0 flex-1"><div className="font-medium text-fg">Windows</div><div className="text-xs text-fg-3">Double-click the .reg file to add it for the signed-in user (HKCU). Intune or Group Policy can set the same value machine-wide.</div></div>
          <button type="button" className={BTN} onClick={() => download(CONNECT_FILES.windows, windowsReg(url), 'text/plain')}><Download size={13} aria-hidden /> .reg</button>
        </li>
        <li className="flex flex-wrap items-center gap-3 px-3 py-2.5">
          <Terminal size={16} className="text-fg-3" aria-hidden />
          <div className="min-w-0 flex-1"><div className="font-medium text-fg">Linux</div><div className="text-xs text-fg-3">Save as <span className="font-mono">/etc/claude-desktop/managed-settings.json</span>, owned by root and not writable by the user, or Claude Desktop ignores it.</div></div>
          <button type="button" className={BTN} onClick={() => download(CONNECT_FILES.linux, linuxJson(url), 'application/json')}><Download size={13} aria-hidden /> managed-settings.json</button>
        </li>
      </ul>
      <p className="text-xs text-fg-3">
        Profiles a person installs themselves can also be removed by them; only your MDM can make the setting permanent.
        Claude Code isn't covered here: it only signs in to a gateway on a private network address, and this gateway is reachable from the internet.
      </p>
    </div>
  );
}

/** Invite people: emails, policy groups and console access → dry-run preview (who gets which policy) → send. */
export function InviteSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ctx = useOnboarding();
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [groups, setGroups] = useState<string[]>([]);
  const [access, setAccess] = useState<InviteAccess>('none');
  // Monthly spend cap for the people this invites; starts at the console's default, empty = no cap.
  const [capText, setCapText] = useState<string | null>(null);
  const [preview, setPreview] = useState<InviteResp | null>(null);
  const [done, setDone] = useState<InviteResp | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const emails = useMemo(() => parseEmails(text), [text]);
  const c = ctx.data;
  const reset = () => { setText(''); setGroups([]); setAccess('none'); setCapText(null); setPreview(null); setDone(null); setErr(null); };
  const capShown = capText ?? (c?.defaultMonthlyCapUsd == null ? '' : String(c.defaultMonthlyCapUsd));
  const capUsd = parseUsd(capShown);
  const capInvalid = Number.isNaN(capUsd as number);
  // The console's own groups are chosen under Console access, never as policy groups.
  const policyGroups = c?.groups?.filter((g) => !(c.consoleGroups ?? ['console-admins', 'console-viewers']).includes(g)) ?? null;
  const close = () => { reset(); onClose(); };
  const run = async (dry: boolean) => {
    setBusy(true); setErr(null);
    try {
      const r = await invite(emails, groups, dry, access, c?.capsEnforced ? capUsd : undefined);
      if (dry) setPreview(r); else { setDone(r); qc.invalidateQueries({ queryKey: ['/users'] }); }
    } catch (e) { setErr(draftErrorMessage(e)); } finally { setBusy(false); }
  };
  const ready = preview?.rows.filter((r) => r.outcome === 'ready').length ?? 0;
  const rows = done?.rows ?? preview?.rows ?? [];
  return (
    <Sheet open={open} onClose={close} title={done ? 'Invitations sent' : 'Add people'} width={640}>
      {!c ? <p className="text-sm text-fg-3">{ctx.error ? 'Onboarding details are unavailable.' : 'Loading…'}</p> : done ? (
        <div className="space-y-5">
          <ResultTable rows={rows} />
          <div><h3 className="mb-2 text-sm font-semibold text-fg">Send them this to connect Claude Desktop</h3><ConnectGuide ctx={c} /></div>
          <div className="flex justify-end gap-2"><button type="button" className={BTN} onClick={reset}>Invite more</button><button type="button" className={PRIMARY} onClick={close}>Done</button></div>
        </div>
      ) : (
        <div className="space-y-4">
          {!c.writable && <p className="rounded-ctl border border-line border-l-[3px] border-l-warn bg-panel px-3 py-2 text-sm text-fg-2">Inviting is off in the Admin Center. Deploy the Admin Center with onboarding on, or use the local dev server in edit mode.</p>}
          <label className="block space-y-1.5">
            <span className="text-sm font-medium text-fg">Email addresses</span>
            <textarea value={text} onChange={(e) => { setText(e.target.value); setPreview(null); }} rows={4} placeholder={`name@${c.allowedEmailDomains[0] ?? 'example.com'}, one per line or comma-separated`} className={cn(FIELD, 'w-full font-mono')} />
            <span className="block text-xs text-fg-3">
              {emails.length} address{emails.length === 1 ? '' : 'es'} · up to {c.maxInvites} at a time
              {c.allowedEmailDomains.length > 0 && <> · the gateway only lets <span className="font-mono">{c.allowedEmailDomains.join(', ')}</span> sign in</>}
            </span>
          </label>
          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium text-fg">Groups <span className="font-normal text-fg-3">· optional, decides which group policy applies</span></legend>
            {policyGroups === null ? <p className="text-xs text-fg-3">Groups unavailable.</p> : policyGroups.length === 0 ? <p className="text-xs text-fg-3">There are no policy groups yet, so everyone gets the base policy.</p> : (
              <div className="flex flex-wrap gap-3">{policyGroups.map((g) => (
                <label key={g} className="inline-flex items-center gap-1.5 text-sm font-mono"><input type="checkbox" checked={groups.includes(g)} onChange={(e) => { setGroups(e.target.checked ? [...groups, g] : groups.filter((x) => x !== g)); setPreview(null); }} />{g}</label>
              ))}</div>
            )}
            {groups.length > 0 && c.groupMatch === 'none' && <p className="text-xs text-warn">The gateway doesn't read Cognito groups yet (oidc.groups_claim isn't cognito:groups), so group policies won't apply until that's set.</p>}
          </fieldset>
          {c.writable && (
            <fieldset className="space-y-1.5">
              <legend className="text-sm font-medium text-fg">Admin Center access <span className="font-normal text-fg-3">· for the Admin Center, not Claude Desktop</span></legend>
              <div className="flex flex-wrap gap-4">
                {([['none', 'No access', 'Claude Desktop only'], ['viewer', 'View only', 'can open the Admin Center, read-only']] as const).map(([id, label, hint]) => (
                  <label key={id} className="inline-flex items-center gap-1.5 text-sm">
                    <input type="radio" name="invite-console-access" value={id} checked={access === id} onChange={() => { setAccess(id); setPreview(null); }} />
                    <span className="text-fg">{label}</span><span className="text-fg-3">· {hint}</span>
                  </label>
                ))}
              </div>
              <p className="text-xs text-fg-3">Applies to the people this invites. Admin is set when the Admin Center is deployed.</p>
            </fieldset>
          )}
          {c.writable && c.capsEnforced && (
            <label className="block space-y-1.5">
              <span className="text-sm font-medium text-fg">Monthly spend cap <span className="font-normal text-fg-3">· per person, USD</span></span>
              <span className="relative block w-fit">
                <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sm text-fg-3" aria-hidden>$</span>
                <input value={capShown} onChange={(e) => { setCapText(e.target.value); setPreview(null); }} inputMode="decimal" placeholder="no cap" aria-invalid={capInvalid}
                  className={cn('w-32 rounded-ctl border border-line bg-panel py-1.5 pl-6 pr-2.5 text-sm tabular-nums text-fg outline-none focus:border-accent', capInvalid && 'border-bad')} />
              </span>
              <span className={cn('block text-xs', capInvalid ? 'text-bad' : 'text-fg-3')}>{capInvalid ? 'Enter an amount such as 10 or 12.50, or leave it empty for no cap.' : 'Starts at the default for new people (Spend limits). Leave empty for no cap; change it later from the People list.'}</span>
            </label>
          )}
          <div className="rounded-ctl border border-line bg-panel-2/50 px-3 py-2 text-xs text-fg-3">
            Each person gets an invitation email with a temporary password{c.pool?.inviteValidDays ? ` (valid for ${c.pool.inviteValidDays} days)` : ''} and a link to the Claude Desktop setup page.
            {c.pool?.emailSending === 'COGNITO_DEFAULT' && ' Mail goes out from Cognito\'s default sender, which allows about 50 emails a day; set up Amazon SES for more.'}
          </div>
          {rows.length > 0 && <ResultTable rows={rows} />}
          {err && <p role="alert" className="text-sm text-bad">{err}</p>}
          {/* Two steps: Check (a dry run, nothing is sent), then Send. The filled button is always the next one. */}
          <div className="space-y-2 border-t border-line pt-3">
            <ol aria-label="Steps" className="flex items-center gap-1.5 text-xs">
              <li aria-current={!preview ? 'step' : undefined}><Badge sev={preview ? 'ok' : 'info'}>{preview ? '✓ Checked' : '1 Check'}</Badge></li>
              <li aria-hidden className="text-fg-3">→</li>
              <li aria-current={preview ? 'step' : undefined}><Badge sev={preview ? 'info' : 'off'}>2 Send</Badge></li>
            </ol>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <span className="mr-auto text-xs text-fg-3">{!emails.length ? 'Enter at least one email address.' : capInvalid ? 'Fix the spend cap first.' : !preview ? 'Check shows who gets which policy. Nothing is sent.' : !c.writable ? 'Inviting is off in the Admin Center.' : ready === 0 ? 'Nobody in this list can be invited.' : 'Changing a field clears the check.'}</span>
              {preview && <button type="button" className={BTN} disabled={!emails.length || busy || capInvalid} onClick={() => run(true)}>Check again</button>}
              {!preview
                ? <button type="button" className={PRIMARY} disabled={!emails.length || busy || capInvalid} onClick={() => run(true)}>{busy ? 'Checking…' : `Check ${emails.length ? `${emails.length} ` : ''}address${emails.length === 1 ? '' : 'es'}`}</button>
                : <button type="button" className={PRIMARY} disabled={!c.writable || ready === 0 || busy || capInvalid} onClick={() => run(false)}>{busy ? 'Sending…' : `Send ${ready} invitation${ready === 1 ? '' : 's'}`}</button>}
            </div>
          </div>
        </div>
      )}
    </Sheet>
  );
}

function ResultTable({ rows }: { rows: InviteResp['rows'] }) {
  return (
    <ul className="divide-y divide-line/60 rounded-ctl border border-line text-sm">
      {rows.map((r) => (
        <li key={r.email} className="grid gap-x-3 gap-y-0.5 px-3 py-2 sm:grid-cols-[minmax(0,1fr)_auto]">
          <span className="flex min-w-0 items-center gap-2">
            {r.outcome === 'invited' && <CheckCircle2 size={14} className="shrink-0 text-ok" aria-hidden />}
            <span className="truncate font-mono text-fg">{r.email}</span>
          </span>
          <Badge sev={OUTCOME[r.outcome][0]}>{OUTCOME[r.outcome][1]}</Badge>
          <span className="text-xs text-fg-3 sm:col-span-2">
            {r.message}
            {r.policy && <> · gets <span className="font-medium text-fg-2">{r.policy.label}</span>{r.policy.desktop ? ', with Claude Desktop config' : ', but that policy doesn\'t serve Claude Desktop'}</>}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** "How people connect" sheet for the People page header. */
export function ConnectSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ctx = useOnboarding();
  return <Sheet open={open} onClose={onClose} title="How people connect" width={600}>{ctx.data ? <ConnectGuide ctx={ctx.data} /> : <p className="text-sm text-fg-3">{ctx.error ? 'Unavailable.' : 'Loading…'}</p>}</Sheet>;
}
