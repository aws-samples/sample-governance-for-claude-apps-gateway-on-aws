// Forms: Desktop plugin marketplaces and workspace folders, Claude Code sandbox paths, hooks and status
// line. Shapes written here passed the real gateway 2.1.274 check.
import { describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { ConfigResp } from '@/lib/api';
import { Marketplaces } from '@/components/policy/edit/marketplaces';
import { SandboxPaths, WorkspaceFolders } from '@/components/policy/edit/folders';
import { Hooks, StatusLine } from '@/components/policy/edit/hooks';
import { INPUTS } from '@/components/policy/edit/model';
import { renderWithProviders } from '../utils';
const config = { models: [] } as unknown as ConfigResp;
const SHA40 = '0123456789abcdef0123456789abcdef01234567';

test('these settings have their own forms', () => {
  expect(INPUTS['desktop.allowedPluginMarketplaces'].kind).toBe('marketplaces');
  expect(INPUTS['desktop.allowedWorkspaceFolders'].kind).toBe('folders');
  expect(INPUTS['cli.sandbox.filesystem'].kind).toBe('sandboxPaths');
  expect(INPUTS['cli.hooks'].kind).toBe('hooks');
  expect(INPUTS['cli.statusLine'].kind).toBe('statusLine');
});

describe('Marketplaces', () => {
  const setup = (value: unknown) => { const onChange = vi.fn(); renderWithProviders(<Marketplaces label="Plugin marketplaces" value={value} onChange={onChange} config={config} />); return onChange; };
  test('rows show source, installation and pin state', () => {
    setup([{ source: 'github', repo: 'example-org/plugins', ref: SHA40, installationPreference: 'required' }, { source: 'url', url: 'https://p.example.com/m.json' }]);
    const rows = within(screen.getByRole('table', { name: 'Plugin marketplaces' })).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('example-org/plugins');
    expect(rows[0]).toHaveTextContent('Required');
    expect(rows[0]).toHaveTextContent('commit');
    expect(rows[1]).toHaveTextContent('Available');
    expect(rows[1]).toHaveTextContent('not pinned');
  });
  test('add a GitHub marketplace; Required without a commit SHA blocks the save', () => {
    const onChange = setup(undefined);
    fireEvent.click(screen.getByRole('button', { name: /Add marketplace/ }));
    const sheet = screen.getByRole('dialog');
    fireEvent.change(within(sheet).getByLabelText('Repository'), { target: { value: 'example-org/plugins' } });
    fireEvent.change(within(sheet).getByLabelText('Installation'), { target: { value: 'required' } });
    fireEvent.change(within(sheet).getByLabelText('Ref'), { target: { value: 'main' } });
    expect(within(sheet).getByRole('alert')).toHaveTextContent('40-character commit SHA');
    expect(within(sheet).getByRole('button', { name: 'Add marketplace' })).toBeDisabled();
    fireEvent.change(within(sheet).getByLabelText('Ref'), { target: { value: SHA40 } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add marketplace' }));
    expect(onChange).toHaveBeenCalledWith([{ source: 'github', repo: 'example-org/plugins', ref: SHA40, installationPreference: 'required' }]);
  });
  test('switching to a URL source drops the GitHub-only fields and offers the manifest SHA-256 and the gateway sign-in', () => {
    const onChange = setup([{ source: 'github', repo: 'a/b', ref: SHA40, path: 'sub' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Edit a/b' }));
    const sheet = screen.getByRole('dialog');
    fireEvent.click(within(sheet).getByRole('radio', { name: 'marketplace.json URL' }));
    expect(within(sheet).queryByLabelText('Ref')).toBeNull();
    fireEvent.change(within(sheet).getByLabelText('marketplace.json URL'), { target: { value: 'https://gw.example.com/m.json' } });
    fireEvent.change(within(sheet).getByLabelText('Access'), { target: { value: 'inferenceCredential' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save marketplace' }));
    expect(onChange).toHaveBeenCalledWith([{ source: 'url', url: 'https://gw.example.com/m.json', credentialKind: 'inferenceCredential' }]);
  });
  test('a key the source does not take shows the error on the row; Edit as JSON is one click away', () => {
    setup([{ source: 'github', repo: 'a/b', install: 'required' }]);
    expect(screen.getByRole('table')).toHaveTextContent('"install" doesn\'t apply to a github marketplace');
    fireEvent.click(screen.getByRole('button', { name: 'Edit as JSON' }));
    expect(screen.getByRole('textbox', { name: 'Plugin marketplaces' })).toHaveValue(JSON.stringify([{ source: 'github', repo: 'a/b', install: 'required' }], null, 2));
  });
});

describe('WorkspaceFolders', () => {
  const setup = (value: unknown) => { const onChange = vi.fn(); renderWithProviders(<WorkspaceFolders label="Workspace folders" value={value} onChange={onChange} config={config} />); return onChange; };
  test('rows edit access and pre-selected; a bare path stays bare until one is set', () => {
    const onChange = setup(['~/Shared', { path: '~/Projects', mode: 'rw' }]);
    fireEvent.change(screen.getByLabelText('Folder 1 access'), { target: { value: 'ro' } });
    expect(onChange).toHaveBeenLastCalledWith([{ path: '~/Shared', mode: 'ro' }, { path: '~/Projects', mode: 'rw' }]);
    fireEvent.click(screen.getByLabelText('Folder 2 pre-selected'));
    expect(onChange).toHaveBeenLastCalledWith(['~/Shared', { path: '~/Projects', mode: 'rw', isDefaultSelected: true }]);
  });
  test('path checks inline, and an empty list warns', () => {
    setup([{ path: '%HOMEPATH%\\x' }]);
    expect(screen.getByRole('table')).toHaveTextContent('this entry is ignored');
  });
  test('empty list warning', () => {
    setup([]);
    expect(screen.getByText(/allows no folder at all/)).toBeInTheDocument();
  });
  test('add a folder', () => {
    const onChange = setup(undefined);
    fireEvent.change(screen.getByLabelText('Add to Workspace folders'), { target: { value: '/Volumes/Shared' } });
    fireEvent.click(screen.getByRole('button', { name: /Add folder/ }));
    expect(onChange).toHaveBeenCalledWith([{ path: '/Volumes/Shared' }]);
  });
});

describe('SandboxPaths', () => {
  const setup = (value: unknown) => { const onChange = vi.fn(); renderWithProviders(<SandboxPaths label="Sandbox file paths" value={value} onChange={onChange} config={config} />); return onChange; };
  test('rows per path and rule; changing the rule moves the path between lists and keeps other keys', () => {
    const onChange = setup({ allowWrite: ['./build'], denyRead: ['~/.aws'], disabled: false });
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('./build'), expect.stringContaining('~/.aws')]);
    fireEvent.change(screen.getByLabelText('./build rule'), { target: { value: 'denyWrite' } });
    expect(onChange).toHaveBeenLastCalledWith({ disabled: false, denyWrite: ['./build'], denyRead: ['~/.aws'] });
  });
  test('add a path with a rule; // warns', () => {
    const onChange = setup(undefined);
    fireEvent.change(screen.getByLabelText('Add to Sandbox file paths'), { target: { value: '//etc/x' } });
    expect(screen.getByText(/permission-rule form/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Add to Sandbox file paths'), { target: { value: '~/.ssh' } });
    fireEvent.change(screen.getByLabelText('Rule for the new path'), { target: { value: 'denyRead' } });
    fireEvent.click(screen.getByRole('button', { name: /^Add$/ }));
    expect(onChange).toHaveBeenCalledWith({ denyRead: ['~/.ssh'] });
  });
});

describe('Hooks', () => {
  const setup = (value: unknown) => { const onChange = vi.fn(); renderWithProviders(<Hooks label="Managed hooks" value={value} onChange={onChange} config={config} />); return onChange; };
  const value = {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/tools/audit.sh', timeout: 10 }] }],
    SessionStart: [{ hooks: [{ type: 'http', url: 'https://hooks.example.com/start' }] }],
  };
  test('rows show when, matching, runs and timeout; other handler types are listed', () => {
    setup(value);
    const rows = within(screen.getByRole('table', { name: 'Managed hooks' })).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('Before a tool runsPreToolUseBash/opt/tools/audit.sh10 s');
    expect(rows[1]).toHaveTextContent('Session starts');
    expect(rows[1]).toHaveTextContent('everythinghttp hook');
  });
  test('add a hook: event, matcher, command, timeout', () => {
    const onChange = setup(value);
    fireEvent.click(screen.getByRole('button', { name: /Add hook/ }));
    const sheet = screen.getByRole('dialog');
    fireEvent.change(within(sheet).getByLabelText('Event'), { target: { value: 'PostToolUse' } });
    fireEvent.change(within(sheet).getByLabelText('Matcher'), { target: { value: 'Edit|Write' } });
    fireEvent.change(within(sheet).getByLabelText('Command 1'), { target: { value: '/opt/tools/scan.sh' } });
    fireEvent.change(within(sheet).getByLabelText('Command 1 timeout'), { target: { value: '30' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add hook' }));
    expect(onChange).toHaveBeenCalledWith({ ...value, PostToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: '/opt/tools/scan.sh', timeout: 30 }] }] });
  });
  test('an empty command blocks the save; moving a hook to another event keeps the rest', () => {
    const onChange = setup(value);
    fireEvent.click(screen.getByRole('button', { name: 'Edit PreToolUse hook 1' }));
    const sheet = screen.getByRole('dialog');
    fireEvent.change(within(sheet).getByLabelText('Command 1'), { target: { value: '' } });
    expect(within(sheet).getByRole('alert')).toHaveTextContent('enter the command');
    expect(within(sheet).getByRole('button', { name: 'Save hook' })).toBeDisabled();
    fireEvent.change(within(sheet).getByLabelText('Command 1'), { target: { value: '/opt/tools/audit.sh' } });
    fireEvent.change(within(sheet).getByLabelText('Event'), { target: { value: 'PermissionRequest' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save hook' }));
    expect(onChange).toHaveBeenCalledWith({ SessionStart: value.SessionStart, PermissionRequest: value.PreToolUse });
  });
  test('removing the last hook removes the setting', () => {
    const onChange = setup({ Stop: [{ hooks: [{ type: 'command', command: '/x' }] }] });
    fireEvent.click(screen.getByRole('button', { name: 'Remove Stop hook 1' }));
    expect(onChange).toHaveBeenCalledWith(undefined);
  });
});

describe('StatusLine', () => {
  test('one command field writes { type: "command", command }', () => {
    const onChange = vi.fn();
    renderWithProviders(<StatusLine label="Status line" value={undefined} onChange={onChange} config={config} />);
    fireEvent.change(screen.getByLabelText('Status line'), { target: { value: '~/.claude/statusline.sh' } });
    expect(onChange).toHaveBeenCalledWith({ type: 'command', command: '~/.claude/statusline.sh' });
  });
});
