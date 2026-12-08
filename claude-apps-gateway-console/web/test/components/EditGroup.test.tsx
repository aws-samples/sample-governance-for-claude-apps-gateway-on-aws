// The editor's settings list: a setting that carries a check shows in "Configured" too, so its message is never
// hidden. Gateway 2.1.309's serve_to_desktop warning sits on a setting the base hasn't set.
import { describe, expect, test } from 'vitest';
import { screen, within } from '@testing-library/react';
import type { Lint, RawPolicy } from '@shared/policyEdit';
import type { ConfigResp } from '@/lib/api';
import { EditGroup } from '@/components/policy/edit/sections';
import { renderWithProviders } from '../utils';

const config = { models: [], upstreams: [], telemetry: { forward_to: [] }, policies: [] } as unknown as ConfigResp;
// The base sets one runtime setting (Environment), so the section opens on Configured.
const base: RawPolicy = { match: {}, cli: { env: { FOO: '1' } }, desktop: { chatTabEnabled: true } };
const warning: Lint = { severity: 'warning', policy: 0, key: 'extra.serve_to_desktop', message: 'Cowork in Claude Desktop won\'t get these Claude Code settings (deny rules, sandbox, MCP servers). Turn on serve_to_desktop to send them there. Desktop\'s Code tab needs every policy under code: instead, which this setting doesn\'t change.' };
const row = (label: string) => screen.queryAllByRole('listitem').find((li) => li.textContent?.includes(label)) ?? null;

describe('EditGroup', () => {
  test('Configured shows an unset setting that carries a check, with its message and its input', () => {
    renderWithProviders(<EditGroup group="runtime" p={base} base={null} config={config} running="2.1.309" lints={[warning]} onChange={() => undefined} />);
    expect(screen.getByRole('radio', { name: 'Configured' })).toHaveAttribute('aria-checked', 'true');
    const r = row('Claude Code settings in Desktop sessions')!;
    expect(r).toHaveTextContent('Warning: Cowork in Claude Desktop won\'t get these Claude Code settings');
    expect(within(r).getByRole('radio', { name: 'Sent' })).toBeEnabled();
    // It's already on the list, so "Add a setting" doesn't offer it again.
    expect(within(screen.getByRole('combobox', { name: 'Add a setting' })).queryByRole('option', { name: /Claude Code settings in Desktop sessions/ })).toBeNull();
  });
  test('without a check the unset setting stays under "Add a setting"', () => {
    renderWithProviders(<EditGroup group="runtime" p={base} base={null} config={config} running="2.1.309" lints={[]} onChange={() => undefined} />);
    expect(row('Claude Code settings in Desktop sessions')).toBeNull();
    expect(within(screen.getByRole('combobox', { name: 'Add a setting' })).getByRole('option', { name: /Claude Code settings in Desktop sessions/ })).toBeInTheDocument();
  });
});
