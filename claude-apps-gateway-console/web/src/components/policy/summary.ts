import type { Policy } from '@shared/types';

/** Policy name as shown in lists and titles: `Everyone (base)`, `groups: a, b`, `email domain: x`. */
export function policyTitle(p: Policy): string {
  if (p.isCatchAll) return 'Everyone (base)';
  if (p.name) return p.name;
  if (p.match.groups?.length) return `groups: ${p.match.groups.join(', ')}`;
  if (p.match.email_domain) return `email domain: ${p.match.email_domain}`;
  return 'no match rule';
}

/** Match rule in config terms: `everyone`, `groups: [a, b]`, `email_domain: x`. */
export function matchRule(p: Policy): string {
  if (p.isCatchAll) return 'everyone';
  if (p.match.groups?.length) return `groups: [${p.match.groups.join(', ')}]`;
  if (p.match.email_domain) return `email_domain: ${p.match.email_domain}`;
  return 'none';
}

export const policyModels = (p: Policy): string[] => (Array.isArray(p.effective.cli.availableModels) ? (p.effective.cli.availableModels as string[]) : []);






/** Plain-language labels for the top-level keys a group policy sets (it lists only what differs from the base). */
const CHANGE_LABELS: Record<string, string> = {
  availableModels: 'models', enforceAvailableModels: '"Default" pinned to list', permissions: 'permissions', sandbox: 'sandbox',
  hooks: 'hooks', env: 'env', allowedMcpServers: 'allowed MCP', deniedMcpServers: 'denied MCP', enabledPlugins: 'plugins',
  extraKnownMarketplaces: 'marketplaces', strictKnownMarketplaces: 'marketplaces only', parentSettingsBehavior: 'parent settings',
  modelDiscoveryEnabled: 'model discovery', chatTabEnabled: 'Chat tab', coworkTabEnabled: 'Cowork tab', isClaudeCodeForDesktopEnabled: 'Code tab',
  isLocalDevMcpEnabled: 'local MCP', isDesktopExtensionEnabled: 'extensions', isDesktopExtensionSignatureRequired: 'signed extensions',
  banner: 'banner', disabledBuiltinTools: 'Desktop disabled tools', builtinToolPolicy: 'Desktop tool policy', disableAutoUpdates: 'auto-updates',
};

/** What a group policy changes from the base, as short labels (Claude Code keys first, then Desktop). The base itself returns []. */
export function changesFromBase(p: Policy): string[] {
  if (p.isCatchAll) return [];
  const out: string[] = [];
  for (const k of Object.keys(p.cli ?? {})) out.push(CHANGE_LABELS[k] ?? k);
  for (const k of Object.keys(p.desktop ?? {})) out.push(CHANGE_LABELS[k] ? `Desktop ${CHANGE_LABELS[k]}`.replace('Desktop Desktop', 'Desktop') : `desktop.${k}`);
  // Policy-level key (gateway 2.1.309): its own serve_to_desktop, inherited from the base otherwise.
  if (p.serveToDesktopOwn !== undefined) out.push(`Claude Code in Desktop sessions ${p.serveToDesktopOwn ? 'on' : 'off'}`);
  return [...new Set(out)];
}
