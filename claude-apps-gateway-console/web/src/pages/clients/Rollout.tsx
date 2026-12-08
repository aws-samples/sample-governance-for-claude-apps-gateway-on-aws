// Rollout: the files an MDM pushes so Claude apps use the gateway, one platform
// at a time, and whether devices are picking them up over the selected range. Both columns scroll on their own.
// Nothing here is editable in place: the files derive from the gateway URL; the two policy settings link to the editor.
import { useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Copy, Download, FileCode2, Activity } from 'lucide-react';
import { useApi, useSigninFunnel, useUsers, type ConfigResp } from '@/lib/api';
import type { Meta } from '@shared/types';
import { CopyBtn, Panel, Mono, Rows, Seg, Skeleton, cn } from '@/components/ui';
import { Fill, Scroll } from '@/components/layout';
import { Page } from '@/components/page';
import { CONNECT_FILES, LINUX_SETTINGS_PATH, download, linuxJson, macProfile, windowsReg } from '@/lib/onboarding';
import { useRange } from '@/lib/range';
import { keepRange } from '@/shell/nav';
import { fmtInt } from '@/lib/format';
import { BTN } from '@/components/policy/edit/DraftsPanel';

type Os = 'mac' | 'windows' | 'linux';
/** Static facts from the gateway docs (../claude-apps-gateway/README.md, "How developers connect"). */
const OS: Record<Os, { label: string; codePath: string; codeAlt: string | null; desktopShips: string; desktopFile: keyof typeof CONNECT_FILES | null; desktopLabel: string }> = {
  mac: { label: 'macOS', codePath: '/Library/Application Support/ClaudeCode/managed-settings.json', codeAlt: 'the com.anthropic.claudecode managed-preferences domain', desktopShips: 'as a configuration profile', desktopFile: 'mac', desktopLabel: 'Download .mobileconfig' },
  windows: { label: 'Windows', codePath: 'C:\\Program Files\\ClaudeCode\\managed-settings.json', codeAlt: 'Group Policy via the HKLM registry', desktopShips: 'as a registry policy', desktopFile: 'windows', desktopLabel: 'Download .reg' },
  linux: { label: 'Linux / WSL', codePath: '/etc/claude-code/managed-settings.json', codeAlt: null, desktopShips: `as ${LINUX_SETTINGS_PATH}`, desktopFile: 'linux', desktopLabel: 'Download .json' },
};

function FileBlock({ title, note, value, actions, children }: { title: string; note: ReactNode; value: unknown; actions?: ReactNode; children?: ReactNode }) {
  const text = JSON.stringify(value, null, 2);
  return (
    <section className="min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 className="text-sm font-semibold text-fg">{title}</h3><span className="text-xs text-fg-3">{note}</span>
        <span className="ml-auto flex items-center gap-2"><button type="button" className={BTN} onClick={() => { void navigator.clipboard.writeText(text); }}><Copy size={13} aria-hidden /> Copy JSON</button>{actions}</span>
      </div>
      {children}
      <pre className="mt-2 overflow-x-auto rounded-ctl border border-line bg-panel-2/60 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-fg-2"><code>{text}</code></pre>
    </section>
  );
}

export function Rollout() {
  const { search } = useLocation();
  const { range } = useRange();
  const [os, setOs] = useState<Os>(() => (/Win/.test(navigator.platform) ? 'windows' : /Linux/.test(navigator.platform) ? 'linux' : 'mac'));
  const c = useApi<ConfigResp>('/config', undefined, { ranged: false, refetchInterval: 300_000 });
  const meta = useApi<Meta & { taskDefinition?: string }>('/meta', undefined, { ranged: false, refetchInterval: 120_000 });
  const users = useUsers();
  const fl = useSigninFunnel();

  // /meta needs AWS; the saved config carries the same public URL.
  const publicUrl = (meta.data?.gatewayPublicUrl ?? c.data?.listen.public_url)?.replace(/\/+$/, '') ?? null;
  const url = publicUrl ?? 'https://<gateway public URL>';
  const bootstrapUrl = `${url}/user/bootstrap`;
  const codeFile = { forceLoginMethod: 'gateway', forceLoginGatewayUrl: url, parentSettingsBehavior: 'merge' };
  const desktopFile = { bootstrapUrl };
  const o = OS[os];
  const downloadDesktop = () => {
    if (!publicUrl) return;
    const host = new URL(publicUrl).host;
    if (os === 'mac') download(CONNECT_FILES.mac, macProfile(bootstrapUrl, host), 'application/x-apple-aspen-config');
    else if (os === 'windows') download(CONNECT_FILES.windows, windowsReg(bootstrapUrl), 'application/octet-stream');
    else download(CONNECT_FILES.linux, linuxJson(bootstrapUrl), 'application/json');
  };

  // Is it working: the same definitions Apps & versions uses.
  const policies = c.data?.policies ?? [];
  const desktopPolicy = (i: number | null) => i != null && policies[i]?.effective.desktop != null;
  const people = users.data?.users ?? [];
  const signedIn = people.filter((u) => !u.neverSignedIn); // suspended included: their app may still fetch
  const fetching = signedIn.filter((u) => (u.activity?.bootstraps ?? 0) + (u.activity?.managed ?? 0) > 0);
  const notFetching = signedIn.filter((u) => u.enabled && desktopPolicy(u.policyIndex) && !fetching.includes(u));
  const served = fl.data?.steps.find((s) => s.step === 'desktop_bootstrap.serve')?.n;
  const denied = fl.data?.bootstrapDenied ?? 0;
  const base = policies.find((x) => x.isCatchAll) ?? policies[0];
  const optedIn = policies.filter((x) => x.effective.desktop != null).length;
  const parentMerge = base?.effective.cli.parentSettingsBehavior;
  const consoleUrl = typeof location !== 'undefined' ? location.origin : '';
  const ready = (!!users.data || !!users.error) && (!!c.data || !!c.error);
  const stat = (v: ReactNode, label: string, detail: ReactNode, cls?: string) => (
    <div className="rounded-ctl border border-line px-3 py-2.5"><div className="text-xs text-fg-3">{label}</div><div className={cn('mt-0.5 text-lg font-semibold tabular-nums', cls)}>{v}</div><div className="text-xs text-fg-2">{detail}</div></div>
  );
  const sk = <Skeleton h={20} w={40} />;

  return (
    <Page>
      <Fill mode="max" className="grid gap-4 xl:grid-cols-[1.35fr_1fr] items-stretch" deps={[os, !!c.data]}>
        <Panel icon={FileCode2} title="Files to push" subtitle="What your MDM (Jamf, Intune…) puts on each device" source="gateway.yaml listen.public_url · gateway docs" className="flex min-h-0 flex-col"
          right={<Seg<Os> ariaLabel="Platform" value={os} onChange={setOs} options={(Object.keys(OS) as Os[]).map((k) => ({ id: k, label: OS[k].label }))} />}>
          {!c.data && !c.error && !meta.data ? <Rows n={6} /> : (
            <Scroll label="Files to push" className="space-y-5">
              <FileBlock title="Claude Code · managed-settings.json" note="points /login at the gateway" value={codeFile}>
                <p className="mt-1 text-xs text-fg-3">Path <Mono>{o.codePath}</Mono>{o.codeAlt ? <> · or {o.codeAlt}</> : null}</p>
              </FileBlock>
              <FileBlock title="Claude Desktop · managed configuration" note="Desktop's own MDM key" value={desktopFile}
                actions={<button type="button" className={BTN} disabled={!publicUrl} onClick={downloadDesktop}><Download size={13} aria-hidden /> {o.desktopLabel}</button>}>
                <p className="mt-1 text-xs text-fg-3">Ships {o.desktopShips} · the same file people get from the <a href="/connect" className="text-accent underline underline-offset-2" target="_blank" rel="noreferrer">setup page</a></p>
              </FileBlock>
              <p className="text-xs text-fg-3">Only the highest-priority admin source counts: a profile or registry policy outranks the file, and the gateway's policy <span className="font-mono">cli</span> block outranks both. If you deliver policy via Group Policy or a configuration profile, put all three Claude Code keys there instead of the file.</p>
            </Scroll>
          )}
        </Panel>

        <Panel icon={Activity} title="Is it working?" subtitle={`Devices fetching their settings · last ${range}`} source="Gateway audit log · directory · gateway.yaml" className="flex min-h-0 flex-col">
          <Scroll label="Rollout status" className="flex flex-col">
            <div className="grid gap-2 sm:grid-cols-3">
              {stat(ready ? fmtInt(fetching.length) : sk, 'People fetching settings', ready ? `of ${fmtInt(signedIn.length)} signed in` : '')}
              {stat(ready ? fmtInt(notFetching.length) : sk, 'Signed in, not fetching', 'profile missing or app not pointed here')}
              {stat(fl.data ? fmtInt(denied) : fl.error ? '—' : sk, 'Fetches denied', fl.data ? `of ${fmtInt(served ?? 0)}` : '', denied > 0 ? 'text-bad' : undefined)}
            </div>
            {notFetching.length > 0 && <p className="mt-2 text-xs text-fg-2">Not fetching: {notFetching.slice(0, 5).map((u) => u.email ?? u.sub).join(', ')}{notFetching.length > 5 ? ` and ${notFetching.length - 5} more` : ''} · <Link to={keepRange('/clients/apps?show=settings', search)} className="text-accent">Apps &amp; versions →</Link></p>}

            <h3 className="mt-5 mb-2 text-sm font-semibold text-fg">Before you push</h3>
            <dl className="grid grid-cols-[170px_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
              <dt className="text-fg-3">Gateway URL</dt><dd className="flex min-w-0 items-center gap-1">{publicUrl ? <><span className="min-w-0 truncate font-mono text-xs" title={publicUrl}>{publicUrl}</span><CopyBtn text={publicUrl} /></> : c.data ? <span className="text-fg-2">listen.public_url is not set</span> : <Skeleton h={12} w={200} />}</dd>
              <dt className="text-fg-3">Desktop settings policy</dt>
              <dd className="min-w-0 text-fg-2">{!c.data ? (c.error ? 'Configuration unavailable' : <Skeleton h={12} w={160} />) : <>{optedIn} of {policies.length} {policies.length === 1 ? 'policy has' : 'policies have'} a <span className="font-mono">desktop:</span> block{optedIn ? '' : ' (Desktop gets 404)'} · <Link to={keepRange('/access/policies', search)} className="text-accent">Policies →</Link></>}</dd>
              <dt className="text-fg-3">Base policy merge</dt>
              <dd className="min-w-0 text-fg-2">{!c.data ? (c.error ? 'Configuration unavailable' : <Skeleton h={12} w={160} />) : <><span className="font-mono">parentSettingsBehavior</span> {parentMerge ? <>is <span className="font-mono">{String(parentMerge)}</span></> : 'not set'} in the base policy · <Link to={keepRange(`/access/policies/${base?.index ?? 0}#runtime`, search)} className="text-accent">Edit →</Link></>}</dd>
              <dt className="text-fg-3">Setup page for people</dt><dd className="flex min-w-0 items-center gap-1"><span className="min-w-0 truncate font-mono text-xs" title={`${consoleUrl}/connect`}>{`${consoleUrl}/connect`}</span><CopyBtn text={`${consoleUrl}/connect`} /></dd>
            </dl>
            <p className="mt-auto pt-4 text-xs text-fg-3">Settings changes reach devices on the next gateway redeploy; devices re-fetch about every 10 minutes.</p>
          </Scroll>
        </Panel>
      </Fill>
    </Page>
  );
}

