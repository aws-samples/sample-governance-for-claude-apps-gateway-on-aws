// Checks shared by the forms and publish: MCP server shapes per client, the Desktop equivalent of a Claude
// Code file rule, and the new Desktop branding / telemetry keys.
import { describe, expect, it } from 'vitest';
import { credentialHeader, desktopEquivalent, lintPolicies, mcpProblems, type LintContext, type RawPolicy } from '../../src/shared/policyEdit.js';

const ctx: LintContext = { modelIds: ['claude-opus-5-5'], gatewayVersion: '2.1.274', tracesDestination: false };
const msgs = (v: ReturnType<typeof mcpProblems>, sev?: 'error' | 'warning') => v.filter((p) => !sev || p.severity === sev).map((p) => p.message);

describe('mcpProblems: Claude Desktop (list of entries)', () => {
  // Every entry here passed the real gateway 2.1.274 check on 2026-10-06.
  it('accepts http, stdio and built-in entries', () => {
    expect(mcpProblems('desktop', [
      { name: 'docs', transport: 'http', url: 'https://mcp.example.corp/docs', headers: { 'X-Team': 'platform' }, toolPolicy: { '*': 'allow', search: 'ask' } },
      { name: 'local', transport: 'stdio', command: '/opt/tools/mcp', args: ['--x'] },
      { name: 'Microsoft 365', server: 'microsoft365', tenantId: '00000000-0000-0000-0000-000000000000', clientId: '11111111-1111-1111-1111-111111111111' },
      { name: 'GitHub', server: 'github', clientId: 'Iv1.exampleclient01' },
      { name: 'Web search', server: 'websearch', provider: 'brave', headersHelper: '/opt/tools/brave-key.sh' },
    ])).toEqual([]);
  });
  // The gateway rejected each of these at boot ("entry … dropped — tenantId: Invalid input …").
  it('requires each built-in server\'s own fields', () => {
    expect(msgs(mcpProblems('desktop', [{ name: 'M', server: 'microsoft365' }]))).toEqual(['M: enter the Microsoft Entra tenant ID.', 'M: enter the app client ID.']);
    expect(msgs(mcpProblems('desktop', [{ name: 'G', server: 'github' }]))).toEqual(['G: enter the OAuth app client ID.']);
    expect(msgs(mcpProblems('desktop', [{ name: 'W', server: 'websearch' }]))[0]).toMatch(/choose a search provider/);
    expect(msgs(mcpProblems('desktop', [{ name: 'W', server: 'websearch', provider: 'brave' }]))[0]).toMatch(/headers helper/);
    expect(msgs(mcpProblems('desktop', [{ name: 'W', server: 'websearch', provider: 'custom', headersHelper: '/x' }]))[0]).toMatch(/custom search endpoint/);
  });
  it('rejects the Claude Code shape, missing names and duplicates', () => {
    expect(msgs(mcpProblems('desktop', { docs: { type: 'http', url: 'https://x' } }))[0]).toMatch(/takes a list/);
    expect(msgs(mcpProblems('desktop', [{ transport: 'http', url: 'https://x' }]))[0]).toMatch(/give the server a name/);
    expect(msgs(mcpProblems('desktop', [{ name: 'a', transport: 'http', url: 'https://x' }, { name: 'A', transport: 'http', url: 'https://y' }]))[0]).toMatch(/Two servers/);
  });
  it('checks transports, URLs, commands, built-ins and tool permissions', () => {
    expect(msgs(mcpProblems('desktop', [{ name: 'a', transport: 'ws', url: 'https://x' }]))[0]).toMatch(/transport must be/);
    expect(msgs(mcpProblems('desktop', [{ name: 'a', transport: 'http', url: 'http://x' }]))[0]).toMatch(/HTTPS/);
    expect(msgs(mcpProblems('desktop', [{ name: 'a', transport: 'http' }]))[0]).toMatch(/enter the server's URL/);
    expect(msgs(mcpProblems('desktop', [{ name: 'a', transport: 'stdio', command: 'mcp-server' }]))[0]).toMatch(/absolute path/);
    expect(msgs(mcpProblems('desktop', [{ name: 'a', server: 'slack' }]))[0]).toMatch(/microsoft365, websearch, github/);
    expect(msgs(mcpProblems('desktop', [{ name: 'a', server: 'github', transport: 'http' }]))[0]).toMatch(/not both/);
    expect(msgs(mcpProblems('desktop', [{ name: 'a', transport: 'http', url: 'https://x', toolPolicy: { send: 'deny' } }]))[0]).toMatch(/blocked, ask or allow/);
  });
  it('a missing transport is only a warning (the gateway accepts it with a deprecation warning)', () => {
    expect(msgs(mcpProblems('desktop', [{ name: 'a', url: 'https://x' }]), 'warning')[0]).toMatch(/no transport/);
    expect(msgs(mcpProblems('desktop', [{ name: 'a', url: 'https://x' }]), 'error')).toEqual([]);
  });
  it('blocks credentials in static headers', () => {
    expect(msgs(mcpProblems('desktop', [{ name: 'a', transport: 'http', url: 'https://x', headers: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.x' } }]))[0]).toMatch(/header Authorization looks like a credential/);
    expect(credentialHeader('X-Team', 'platform')).toBe(false);
    expect(credentialHeader('X-Api-Key', 'abc')).toBe(true);
  });
});

describe('mcpProblems: Claude Code (object keyed by name)', () => {
  it('accepts http/sse entries keyed by a valid name', () => {
    expect(mcpProblems('code', { docs: { type: 'http', url: 'https://mcp.example.corp/docs' }, 'jira-sse': { type: 'sse', url: 'https://jira.example.corp/sse' } })).toEqual([]);
  });
  it('rejects the Desktop list shape, stdio, bad names and non-HTTPS', () => {
    expect(msgs(mcpProblems('code', [{ name: 'docs', transport: 'http', url: 'https://x' }]))[0]).toMatch(/keyed by name/);
    expect(msgs(mcpProblems('code', { docs: { type: 'stdio', command: '/x' } }))[0]).toMatch(/http or sse/);
    expect(msgs(mcpProblems('code', { 'my docs': { type: 'http', url: 'https://x' } }))[0]).toMatch(/letters, digits/);
    expect(msgs(mcpProblems('code', { docs: { type: 'http', url: 'http://x' } }))[0]).toMatch(/HTTPS/);
  });
});

describe('desktopEquivalent', () => {
  it('turns project-relative Read/Edit rules into //-anchored Desktop entries', () => {
    expect(desktopEquivalent('Read(**/.env)')).toBe('Read(//**/.env)');
    expect(desktopEquivalent('Read(./.env)')).toBe('Read(//**/.env)');
    expect(desktopEquivalent('Read(./secrets/**)')).toBe('Read(//**/secrets/**)');
    expect(desktopEquivalent('Edit(//etc/**)')).toBe('Edit(//etc/**)');
    expect(desktopEquivalent('Read(~/.ssh/**)')).toBe('Read(~/.ssh/**)');
  });
  it('has no equivalent for settings-relative paths or other tools', () => {
    expect(desktopEquivalent('Read(/docs/**)')).toBeNull();
    expect(desktopEquivalent('Bash(rm -rf *)')).toBeNull();
    expect(desktopEquivalent('WebSearch')).toBeNull();
  });
});

describe('lintPolicies: MCP and new Desktop keys', () => {
  const base = (desktop: Record<string, unknown>, cli: Record<string, unknown> = {}): RawPolicy => ({ match: {}, cli: { availableModels: ['claude-opus-5-5'], ...cli }, desktop: { chatTabEnabled: true, ...desktop } });
  const errs = (p: RawPolicy) => lintPolicies([p], ctx).filter((l) => l.severity === 'error').map((l) => `${l.key}: ${l.message}`);
  it('runs the MCP checks for each client', () => {
    expect(errs(base({ managedMcpServers: { docs: {} } }))[0]).toMatch(/^desktop\.managedMcpServers: Claude Desktop takes a list/);
    expect(errs(base({}, { managedMcpServers: [{ name: 'x' }] }))[0]).toMatch(/^cli\.managedMcpServers: Claude Code takes servers keyed by name/);
  });
  it('checks the display name, subtitle and on/off keys', () => {
    expect(errs(base({ deploymentDisplayName: 'Example Health - Claude Desktop', deploymentDisplaySubtitle: 'Clinical pilot', endUserAttribution: true, disableEssentialTelemetry: false, disableNonessentialServices: true }))).toEqual([]);
    expect(errs(base({ deploymentDisplayName: 'x'.repeat(61) }))[0]).toMatch(/at most 60/);
    expect(errs(base({ deploymentDisplayName: '' }))[0]).toMatch(/must be text/);
    expect(errs(base({ endUserAttribution: 'yes' }))[0]).toMatch(/^desktop\.endUserAttribution: Desktop expects On or Off/);
    expect(lintPolicies([base({ deploymentDisplaySubtitle: 'Pilot' })], ctx).some((l) => l.severity === 'warning' && /set a display name too/.test(l.message))).toBe(true);
  });
});
