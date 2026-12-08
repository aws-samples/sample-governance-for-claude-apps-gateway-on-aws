// Checks shared by the forms and publish: Desktop plugin marketplaces and workspace folders, Claude Code
// sandbox filesystem paths, hooks and status line.
import { describe, expect, it } from 'vitest';
import {
  folderProblems, hookProblems, lintPolicies, marketplaceProblems, sandboxPathProblems, statusLineProblems,
  type LintContext, type RawPolicy,
} from '../../src/shared/policyEdit.js';

type P = { severity: string; message: string };
const msgs = (v: P[], sev?: 'error' | 'warning') => v.filter((p) => !sev || p.severity === sev).map((p) => p.message);
const SHA40 = '0123456789abcdef0123456789abcdef01234567';
const SHA64 = '0123456789abcdef'.repeat(4);

describe('marketplaceProblems', () => {
  // Every accepted entry here passed the real gateway 2.1.274 check on 2026-10-06; every rejected one failed it.
  it('accepts github, git and url sources', () => {
    expect(marketplaceProblems([
      { source: 'github', repo: 'example-org/plugins', installationPreference: 'available' },
      { source: 'github', repo: 'a/b', ref: SHA40, path: 'sub', expectedName: 'corp.plugins', installationPreference: 'required', credentialKind: 'credentialHelper', credentialHelper: '/opt/x' },
      { source: 'git', url: 'https://git.example.corp/plugins.git', ref: SHA40, path: 'marketplace', credentialKind: 'userGit', installationPreference: 'auto_install' },
      { source: 'url', url: 'https://plugins.example.corp/marketplace.json', expectedName: 'corp-plugins', installationPreference: 'required', manifestSha256: SHA64 },
      { source: 'url', url: 'https://gateway.example.corp/m.json', credentialKind: 'inferenceCredential' },
    ])).toEqual([]);
  });
  it('checks source, repo, URL, name, installation and access values', () => {
    expect(msgs(marketplaceProblems({}))[0]).toMatch(/must be a list/);
    expect(msgs(marketplaceProblems([{ source: 'npm', repo: 'a/b' }]))[0]).toMatch(/source must be github, git or url/);
    expect(msgs(marketplaceProblems([{ source: 'github', repo: 'plugins' }]))[0]).toMatch(/owner\/repo/);
    expect(msgs(marketplaceProblems([{ source: 'git', url: 'http://git.example.corp/x.git' }]))[0]).toMatch(/Git remote URL must be HTTPS/);
    expect(msgs(marketplaceProblems([{ source: 'url', url: 'ftp://x' }]))[0]).toMatch(/marketplace.json URL must be HTTPS/);
    expect(msgs(marketplaceProblems([{ source: 'github', repo: 'a/b', expectedName: '-bad.' }]))[0]).toMatch(/expected name/);
    expect(msgs(marketplaceProblems([{ source: 'github', repo: 'a/b', installationPreference: 'always' }]))[0]).toMatch(/available, auto_install or required/);
    expect(msgs(marketplaceProblems([{ source: 'github', repo: 'a/b', credentialKind: 'token' }]))[0]).toMatch(/anonymous, userGit/);
    expect(msgs(marketplaceProblems([{ source: 'git', url: 'https://g.example.corp/p.git', credentialKind: 'inferenceCredential' }]))[0]).toMatch(/url source/);
    expect(msgs(marketplaceProblems([{ source: 'github', repo: 'a/b', credentialKind: 'credentialHelper' }]))[0]).toMatch(/credential helper executable/);
    expect(msgs(marketplaceProblems([{ source: 'github', repo: 'a/b', credentialHelper: '/x' }]))[0]).toMatch(/only applies when access is credentialHelper/);
    expect(msgs(marketplaceProblems([{ source: 'url', url: 'https://x/m.json', manifestSha256: 'abc' }]))[0]).toMatch(/64 hex/);
  });
  it('rejects sub-keys the source does not take (the gateway refuses to boot on them)', () => {
    expect(msgs(marketplaceProblems([{ source: 'url', url: 'https://x/m.json', ref: 'main' }]))[0]).toMatch(/"ref" doesn't apply to a url marketplace/);
    expect(msgs(marketplaceProblems([{ source: 'url', url: 'https://x/m.json', path: 'x' }]))[0]).toMatch(/"path"/);
    expect(msgs(marketplaceProblems([{ source: 'github', repo: 'a/b', manifestSha256: SHA64 }]))[0]).toMatch(/"manifestSha256" doesn't apply to a github/);
    expect(msgs(marketplaceProblems([{ source: 'github', repo: 'a/b', url: 'https://github.com/a/b' }]))[0]).toMatch(/"url"/);
    expect(msgs(marketplaceProblems([{ source: 'git', url: 'https://g/p.git', repo: 'a/b' }]))[0]).toMatch(/"repo"/);
    expect(msgs(marketplaceProblems([{ source: 'github', repo: 'a/b', install: 'required' }]))[0]).toMatch(/"install"/);
  });
  it('requires a pin for auto_install / required', () => {
    expect(msgs(marketplaceProblems([{ source: 'github', repo: 'a/b', installationPreference: 'auto_install', ref: 'main' }]))[0]).toMatch(/40-character commit SHA/);
    expect(msgs(marketplaceProblems([{ source: 'url', url: 'https://x/m.json', installationPreference: 'required' }]))[0]).toMatch(/SHA-256 of the exact marketplace.json/);
  });
});

describe('folderProblems', () => {
  it('accepts absolute, ~ and supported %VAR% paths', () => {
    expect(folderProblems([
      { path: '~/Projects', mode: 'rw', isDefaultSelected: true },
      { path: '/Volumes/Shared', mode: 'ro' },
      { path: '%OneDriveCommercial%\\Documents' },
      { path: 'C:\\Work' },
      '~/Shared', // a bare string entry is accepted too
    ])).toEqual([]);
  });
  it('warns that an empty list allows no folder', () => {
    expect(msgs(folderProblems([]), 'warning')[0]).toMatch(/allows no folder at all/);
  });
  it('checks paths, %VAR% names, mode and pre-selected', () => {
    expect(msgs(folderProblems([{ path: '' }]))[0]).toMatch(/enter a path/);
    expect(msgs(folderProblems([{ path: 'Projects' }]), 'warning')[0]).toMatch(/isn't an absolute path/);
    expect(msgs(folderProblems([{ path: '%HOMEPATH%\\x' }]), 'warning')[0]).toMatch(/this entry is ignored/);
    expect(msgs(folderProblems([{ path: '~/x', mode: 'write' }]))[0]).toMatch(/rw or ro/);
    expect(msgs(folderProblems([{ path: '~/x', isDefaultSelected: 'yes' }]))[0]).toMatch(/pre-selected/);
  });
});

describe('sandboxPathProblems', () => {
  it('accepts the four path lists', () => {
    expect(sandboxPathProblems({ allowWrite: ['./build', '/tmp/cache'], denyWrite: ['~/.ssh'], denyRead: ['~/.aws'], allowRead: ['~/.aws/config'] })).toEqual([]);
  });
  it('checks shape, blanks and the permission-rule // form', () => {
    expect(msgs(sandboxPathProblems(['x']))[0]).toMatch(/must be an object/);
    expect(msgs(sandboxPathProblems({ allowWrite: './build' }))[0]).toMatch(/allowWrite must be a list/);
    expect(msgs(sandboxPathProblems({ denyRead: [' '] }))[0]).toMatch(/blank/);
    expect(msgs(sandboxPathProblems({ denyRead: ['//etc/secrets'] }), 'warning')[0]).toMatch(/permission-rule form/);
  });
});

describe('hookProblems', () => {
  it('accepts command hooks and keeps other handler types', () => {
    expect(hookProblems({
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/tools/check-bash.sh', timeout: 30 }] }],
      SessionStart: [{ hooks: [{ type: 'http', url: 'https://hooks.example.corp/start' }] }],
    })).toEqual([]);
  });
  it('checks events, groups, commands and timeouts', () => {
    expect(msgs(hookProblems([]))[0]).toMatch(/keyed by event/);
    expect(msgs(hookProblems({ BeforeTool: [{ hooks: [{ type: 'command', command: 'x' }] }] }))[0]).toMatch(/isn't a Claude Code hook event/);
    expect(msgs(hookProblems({ PreToolUse: { hooks: [] } }))[0]).toMatch(/must be a list/);
    expect(msgs(hookProblems({ PreToolUse: [{ hooks: [] }] }))[0]).toMatch(/at least one hook/);
    expect(msgs(hookProblems({ PreToolUse: [{ matcher: 3, hooks: [{ type: 'command', command: 'x' }] }] }))[0]).toMatch(/matcher must be text/);
    expect(msgs(hookProblems({ PreToolUse: [{ hooks: [{ command: 'x' }] }] }))[0]).toMatch(/needs a type/);
    expect(msgs(hookProblems({ Stop: [{ hooks: [{ type: 'script', command: '/x' }] }] }))[0]).toMatch(/command, prompt, agent, http, mcp_tool/);
    expect(msgs(hookProblems({ PreToolUse: [{ hooks: [{ type: 'command' }] }] }))[0]).toMatch(/enter the command/);
    expect(msgs(hookProblems({ PreToolUse: [{ hooks: [{ type: 'command', command: 'x', timeout: 0 }] }] }))[0]).toMatch(/positive number/);
  });
});

describe('statusLineProblems', () => {
  it('accepts a command status line and rejects other shapes', () => {
    expect(statusLineProblems({ type: 'command', command: '~/.claude/statusline.sh' })).toEqual([]);
    expect(msgs(statusLineProblems('x'))[0]).toMatch(/must be/);
    expect(msgs(statusLineProblems({ type: 'static', command: 'x' }))[0]).toMatch(/type must be "command"/);
    expect(msgs(statusLineProblems({ type: 'command' }))[0]).toMatch(/Enter the status line command/);
  });
});

describe('lintPolicies wires these checks to their keys', () => {
  const ctx: LintContext = { modelIds: [], gatewayVersion: '2.1.274', tracesDestination: false };
  it('reports each problem against the setting it belongs to', () => {
    const p: RawPolicy = {
      match: {},
      cli: { sandbox: { filesystem: { allowWrite: 'x' } }, hooks: { Nope: [] }, statusLine: { type: 'command' } },
      desktop: { allowedPluginMarketplaces: [{ source: 'npm' }], allowedWorkspaceFolders: [{ path: '~/x', mode: 'write' }] },
    } as RawPolicy;
    const keys = lintPolicies([p], ctx).filter((l) => l.severity === 'error').map((l) => l.key);
    for (const k of ['cli.sandbox.filesystem', 'cli.hooks', 'cli.statusLine', 'desktop.allowedPluginMarketplaces', 'desktop.allowedWorkspaceFolders']) expect(keys).toContain(k);
  });
});
