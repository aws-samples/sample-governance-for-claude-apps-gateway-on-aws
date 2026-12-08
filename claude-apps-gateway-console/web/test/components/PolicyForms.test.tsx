// Forms: the permission rule builder, MCP servers per client, and the banner preview.
import { describe, expect, test, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { RawPolicy } from '@shared/policyEdit';
import type { ConfigResp } from '@/lib/api';
import { RuleList, parseRule, scopeWords, reaches } from '@/components/policy/edit/rules';
import { McpServers } from '@/components/policy/edit/mcp';
import { ControlInput, contrast } from '@/components/policy/edit/inputs';
import { renderWithProviders } from '../utils';

const config = { models: [] } as unknown as ConfigResp;
const base: RawPolicy = { match: {}, cli: { permissions: { deny: ['WebSearch', 'Read(**/.env)'] } }, desktop: { chatTabEnabled: true } };

describe('rule helpers', () => {
  test('scope in words and which client a rule reaches', () => {
    expect(scopeWords(parseRule('Read(**/.env)'))).toBe('**/.env in the project');
    expect(scopeWords(parseRule('Read(//etc/**)'))).toBe('etc/** anywhere on the machine');
    expect(scopeWords(parseRule('Bash(npm run *)'))).toBe('commands matching npm run *');
    expect(scopeWords(parseRule('WebFetch(domain:example.com)'))).toBe('pages on example.com');
    expect(scopeWords(parseRule('WebSearch'))).toBe('whole tool');
    expect(reaches('deny', parseRule('WebSearch'))).toBe('Code + Desktop');
    expect(reaches('deny', parseRule('Read(**/.env)'))).toBe('Claude Code');
    expect(reaches('allow', parseRule('Bash'))).toBe('Claude Code');
    expect(reaches('desktop', parseRule('Read(//**/.env)'))).toBe('Claude Desktop');
  });
});

describe('RuleList (Denied tools)', () => {
  const setup = (policy = base) => {
    const onChange = vi.fn(); const patch = vi.fn();
    renderWithProviders(<RuleList label="Denied tools" variant="deny" value={policy.cli!.permissions && (policy.cli!.permissions as Record<string, unknown>).deny} onChange={onChange} config={config}
      policy={policy} controlKey="cli.permissions.deny" read={(k) => (k === 'cli.permissions.ask' ? undefined : undefined)} patch={patch} />);
    return { onChange, patch };
  };
  test('rows show tool, scope in words and reach; scoped denies offer the Desktop equivalent', () => {
    const { patch } = setup();
    const table = screen.getByRole('table', { name: 'Denied tools' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('WebSearchwhole toolCode + Desktop');
    expect(rows[1]).toHaveTextContent('Read**/.env in the projectClaude Code');
    expect(screen.getByText(/Scoped rules don't reach Desktop/)).toHaveTextContent('adds Read(//**/.env) to Desktop disabled tools');
    fireEvent.click(screen.getByRole('button', { name: 'Also block in Desktop' }));
    expect(patch).toHaveBeenCalledWith([['desktop.disabledBuiltinTools', ['Read(//**/.env)']]]);
  });
  test('add sheet: tool → scope → effect, live preview, and the Desktop equivalent with it', () => {
    const { patch } = setup();
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    const sheet = screen.getByRole('dialog');
    fireEvent.change(within(sheet).getByLabelText('Path pattern'), { target: { value: 'secrets/**' } });
    expect(sheet).toHaveTextContent('Read(./secrets/**)');
    expect(sheet).toHaveTextContent('Claude Code: blocked for secrets/** in the project');
    expect(within(sheet).getByRole('checkbox')).toBeChecked();
    expect(sheet).toHaveTextContent('Also block in Desktop as Read(//**/secrets/**)');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add rule' }));
    expect(patch).toHaveBeenCalledWith([['cli.permissions.deny', ['WebSearch', 'Read(**/.env)', 'Read(./secrets/**)']], ['desktop.disabledBuiltinTools', ['Read(//**/secrets/**)']]]);
  });
  test('MCP tools take no scope; parentheses are refused; changing the effect moves the rule to another list', () => {
    const { patch } = setup();
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    const sheet = screen.getByRole('dialog');
    fireEvent.change(within(sheet).getByLabelText('Tool'), { target: { value: 'mcp' } });
    expect(sheet).toHaveTextContent('MCP tools take no scope.');
    fireEvent.change(within(sheet).getByLabelText('MCP tool name'), { target: { value: 'mcp__docs__search' } });
    fireEvent.click(within(within(sheet).getByRole('radiogroup', { name: 'Effect' })).getByRole('radio', { name: 'Ask' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add rule' }));
    expect(patch).toHaveBeenCalledWith([['cli.permissions.deny', ['WebSearch', 'Read(**/.env)']], ['cli.permissions.ask', ['mcp__docs__search']]]);
  });
  test('an empty scope blocks Add', () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Add rule' })).toBeDisabled();
  });
});

describe('RuleList (Desktop disabled tools)', () => {
  test('WebSearch takes the bare name in Desktop; a relative path warns', () => {
    renderWithProviders(<RuleList label="Desktop disabled tools" variant="desktop" value={['Read(**/x)']} onChange={() => undefined} config={config} />);
    expect(screen.getByRole('table')).toHaveTextContent('is relative, so it only covers');
    fireEvent.click(screen.getByRole('button', { name: /Add rule/ }));
    const sheet = screen.getByRole('dialog');
    fireEvent.change(within(sheet).getByLabelText('Tool'), { target: { value: 'WebSearch' } });
    expect(sheet).toHaveTextContent('WebSearch takes the bare name in Desktop.');
  });
});

describe('McpServers', () => {
  test('Desktop: list rows; built-in Microsoft 365 needs its tenant and client id before Add', () => {
    const onChange = vi.fn();
    renderWithProviders(<McpServers label="Managed MCP servers" client="desktop" value={[{ name: 'docs', transport: 'http', url: 'https://mcp.example.corp/docs', toolPolicy: { '*': 'ask' } }]} onChange={onChange} config={config} />);
    expect(screen.getByRole('table')).toHaveTextContent('docshttp · https://mcp.example.corp/docsall: ask');
    fireEvent.click(screen.getByRole('button', { name: /Add server/ }));
    const sheet = screen.getByRole('dialog');
    expect(sheet).not.toHaveTextContent('enter the'); // a fresh sheet opens without errors
    fireEvent.change(within(sheet).getByLabelText('Server name'), { target: { value: 'Microsoft 365' } });
    fireEvent.click(within(within(sheet).getByRole('radiogroup', { name: 'Transport' })).getByRole('radio', { name: 'Built-in' }));
    expect(sheet).toHaveTextContent('Microsoft 365: enter the Microsoft Entra tenant ID.');
    expect(within(sheet).getByRole('button', { name: 'Add server' })).toBeDisabled();
    fireEvent.change(within(sheet).getByLabelText('Tenant ID'), { target: { value: '00000000-0000-0000-0000-000000000000' } });
    fireEvent.change(within(sheet).getByLabelText('Client ID'), { target: { value: '11111111-1111-1111-1111-111111111111' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add server' }));
    expect(onChange).toHaveBeenCalledWith([
      { name: 'docs', transport: 'http', url: 'https://mcp.example.corp/docs', toolPolicy: { '*': 'ask' } },
      { name: 'Microsoft 365', server: 'microsoft365', tenantId: '00000000-0000-0000-0000-000000000000', clientId: '11111111-1111-1111-1111-111111111111' },
    ]);
  });
  test('Desktop: a credential in a header blocks Add', () => {
    renderWithProviders(<McpServers label="Managed MCP servers" client="desktop" value={undefined} onChange={() => undefined} config={config} />);
    fireEvent.click(screen.getByRole('button', { name: /Add server/ }));
    const sheet = screen.getByRole('dialog');
    fireEvent.change(within(sheet).getByLabelText('Server name'), { target: { value: 'docs' } });
    fireEvent.change(within(sheet).getByLabelText('Server URL'), { target: { value: 'https://mcp.example.corp/docs' } });
    fireEvent.click(within(sheet).getAllByRole('button', { name: /Add$/ })[0]);
    fireEvent.change(within(sheet).getByLabelText('Header 1 name'), { target: { value: 'Authorization' } });
    fireEvent.change(within(sheet).getByLabelText('Header 1 value'), { target: { value: 'Bearer abc' } });
    expect(sheet).toHaveTextContent('header Authorization looks like a credential');
    expect(within(sheet).getByRole('button', { name: 'Add server' })).toBeDisabled();
  });
  test('Claude Code: writes an object keyed by name with type and url; only HTTP and SSE are offered', () => {
    const onChange = vi.fn();
    renderWithProviders(<McpServers label="Managed MCP servers (Claude Code)" client="code" value={undefined} onChange={onChange} config={config} />);
    fireEvent.click(screen.getByRole('button', { name: /Add server/ }));
    const sheet = screen.getByRole('dialog');
    expect(within(within(sheet).getByRole('radiogroup', { name: 'Transport' })).getAllByRole('radio').map((r) => r.textContent)).toEqual(['HTTP', 'SSE']);
    fireEvent.change(within(sheet).getByLabelText('Server name'), { target: { value: 'my docs' } });
    fireEvent.change(within(sheet).getByLabelText('Server URL'), { target: { value: 'https://mcp.example.corp/docs' } });
    expect(sheet).toHaveTextContent('server names can use letters, digits, - and _');
    fireEvent.change(within(sheet).getByLabelText('Server name'), { target: { value: 'docs' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Add server' }));
    expect(onChange).toHaveBeenCalledWith({ docs: { type: 'http', url: 'https://mcp.example.corp/docs' } });
  });
  test('the wrong shape opens as JSON with the reason', () => {
    renderWithProviders(<McpServers label="Managed MCP servers" client="desktop" value={{ docs: { type: 'http' } }} onChange={() => undefined} config={config} />);
    expect(screen.getByText(/Claude Desktop takes a list of servers here/)).toBeInTheDocument();
    expect(screen.getByRole('textbox')).toBeInTheDocument();
  });
});

describe('Banner preview', () => {
  test('shows contrast and the display name from the same policy', () => {
    expect(contrast('#FFA500', '#000000')).toBeCloseTo(10.6, 1);
    renderWithProviders(<ControlInput spec={{ kind: 'banner' }} label="Banner" config={config} onChange={() => undefined}
      value={{ enabled: true, text: 'Example Health - Claude on Amazon Bedrock', backgroundColor: '#FFA500', textColor: '#000000' }}
      read={(k) => (k === 'desktop.deploymentDisplayName' ? 'Example Health - Claude Desktop' : undefined)} />);
    expect(screen.getByLabelText('Banner preview')).toHaveTextContent('Example Health - Claude on Amazon Bedrock');
    expect(screen.getByLabelText('Desktop preview')).toHaveTextContent('Sidebar footer and account menu: Example Health - Claude Desktop');
    expect(screen.getByText(/Contrast 10\.6:1 ✓/)).toBeInTheDocument();
  });
  test('warns on low contrast', () => {
    renderWithProviders(<ControlInput spec={{ kind: 'banner' }} label="Banner" config={config} onChange={() => undefined} value={{ enabled: true, text: 'x', backgroundColor: '#FFFFFF', textColor: '#DDDDDD' }} />);
    expect(screen.getByText(/below 4\.5:1, hard to read/)).toBeInTheDocument();
  });
});
