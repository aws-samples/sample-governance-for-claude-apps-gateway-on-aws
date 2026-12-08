// Offboarding UI: who each action applies to, the Actions menu (keyboard, disabled reasons), and the confirm sheet
// (what changes, typed confirmation for Remove, one request per person, outcome per step).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { eligible } from '@/lib/offboarding';
import { Menu } from '@/components/Menu';
import { OffboardSheet, type OffboardPerson } from '@/components/people/OffboardSheet';
import { PeopleActions } from '@/components/people/PeopleActions';
import { renderWithProviders } from '../utils';

const sent: Array<{ url: string; method: string; body: any }> = [];
function mockFetch(reply: (url: string, body: any) => { status?: number; body: unknown } = () => ({ body: { steps: [{ step: 'sign_in', ok: true, message: 'Sign-in turned off.' }] } })) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if ((init?.method ?? 'GET') !== 'GET') sent.push({ url: String(url), method: init?.method ?? 'GET', body });
    if (String(url).startsWith('/api/people/offboarding')) return Response.json({ records: [], reasons: [], auditRetentionDays: 365, sessionTtlHours: 1, capsEnforced: true });
    const r = reply(String(url), body);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  }));
}
afterEach(() => { vi.unstubAllGlobals(); sent.length = 0; });

const P = (email: string, o: Partial<OffboardPerson> = {}): OffboardPerson => ({ username: `u-${email}`, sub: `sub-${email}`, email, enabled: true, status: 'CONFIRMED', console: null, ...o });
const me = { email: 'boss@example.com' };

describe('eligible', () => {
  it('never offers the admin seat or yourself, and follows the two-step order', () => {
    expect(eligible('suspend', P('a@example.com', { console: 'admin' }), me)).toMatch(/That's the admin/);
    expect(eligible('suspend', P('boss@example.com'), me)).toBe("That's you.");
    expect(eligible('suspend', P('a@example.com'), me)).toBe(true);
    expect(eligible('suspend', P('a@example.com', { status: 'FORCE_CHANGE_PASSWORD' }), me)).toMatch(/Revoke it instead/);
    expect(eligible('remove', P('a@example.com'), me)).toMatch(/Suspend first/);
    expect(eligible('remove', P('a@example.com', { enabled: false }), me)).toBe(true);
    expect(eligible('restore', P('a@example.com', { enabled: false }), me)).toBe(true);
    expect(eligible('revoke-invite', P('a@example.com'), me)).toMatch(/accepted/);
    expect(eligible('no-console', P('a@example.com', { console: 'viewer' }), me)).toBe(true);
  });
});

describe('Menu', () => {
  it('opens with the keyboard, skips nothing, explains disabled items, and closes on Escape', async () => {
    const pick = vi.fn();
    renderWithProviders(<Menu label="Actions" items={[{ id: 'a', label: 'Do it', onSelect: pick }, { separator: true, id: 's' }, { id: 'b', label: 'Remove…', danger: true, onSelect: pick, disabled: 'Suspend first.' }]} />);
    const btn = screen.getByRole('button', { name: 'Actions' });
    btn.focus();
    await userEvent.keyboard('{ArrowDown}');
    const menu = screen.getByRole('menu');
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(2);
    expect(within(menu).getByRole('menuitem', { name: /Remove/ })).toHaveAttribute('aria-disabled', 'true');
    expect(within(menu).getByText('Suspend first.')).toBeInTheDocument();
    await userEvent.keyboard('{ArrowDown}{Enter}');
    expect(pick).not.toHaveBeenCalled();
    await userEvent.keyboard('{ArrowUp}{Enter}');
    expect(pick).toHaveBeenCalledTimes(1);
    await userEvent.click(btn);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(btn).toHaveFocus();
  });
});

describe('OffboardSheet', () => {
  const base = { open: true, onClose: () => {}, me, capsEnforced: true, sessionTtlHours: 1, auditRetentionDays: 365 };
  it('suspend: says what changes and what is kept, skips who it cannot touch, sends reason and note per person', async () => {
    mockFetch();
    renderWithProviders(<OffboardSheet {...base} op="suspend" people={[P('a@example.com', { console: 'viewer' }), P('b@example.com'), P('boss@example.com')]} />);
    expect(screen.getByText(/their own monthly cap is set to \$0/)).toBeInTheDocument();
    expect(screen.getByText(/View-only Admin Center access removed \(1 of them has it\)/)).toBeInTheDocument();
    expect(screen.getByText(/Skipped \(1\)/)).toBeInTheDocument();
    expect(screen.getByText(/kept 365 days/)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox'), 'left_company');
    await userEvent.type(screen.getByRole('textbox'), 'Last day Friday');
    await userEvent.click(screen.getByRole('button', { name: 'Suspend 2' }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0]).toMatchObject({ url: '/api/people/u-a%40example.com/suspend', method: 'POST', body: { reason: 'left_company', note: 'Last day Friday' } });
    expect(await screen.findByText(/2 of 2 done/)).toBeInTheDocument();
  });
  it('remove: needs the email typed before the button works', async () => {
    mockFetch(() => ({ body: { steps: [{ step: 'delete', ok: true, message: 'Removed from the directory.' }] } }));
    renderWithProviders(<OffboardSheet {...base} op="remove" people={[P('a@example.com', { enabled: false })]} />);
    const go = screen.getByRole('button', { name: 'Remove permanently' });
    expect(go).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: /To confirm/ }), 'a@example.com');
    expect(go).toBeEnabled();
    await userEvent.click(go);
    await waitFor(() => expect(sent[0]).toMatchObject({ url: '/api/people/u-a%40example.com/remove', method: 'POST' }));
  });
  it('shows a step that did not finish and the API refusal per person', async () => {
    mockFetch((url) => url.includes('u-b') ? { status: 409, body: { error: 'is_admin', message: "That's the admin." } }
      : { body: { steps: [{ step: 'sign_in', ok: true, message: 'Sign-in turned off.' }, { step: 'sessions', ok: false, message: 'throttled' }] } });
    renderWithProviders(<OffboardSheet {...base} op="suspend" people={[P('a@example.com'), P('b@example.com')]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Suspend 2' }));
    expect(await screen.findByText(/2 need attention/)).toBeInTheDocument();
    expect(screen.getByText(/throttled/)).toBeInTheDocument();
    expect(screen.getByText("That's the admin.")).toBeInTheDocument();
  });
  it('warns that a live session keeps working when caps are off', () => {
    mockFetch();
    renderWithProviders(<OffboardSheet {...base} capsEnforced={false} op="suspend" people={[P('a@example.com')]} />);
    expect(screen.getByText(/keeps working for up to 1 h/)).toBeInTheDocument();
  });
});

describe('PeopleActions', () => {
  const ORDER = [/^Give view-only access/, /^Remove Admin Center access…/, /^Resend invite/, /^Restore access…/, /^(Suspend|Finish suspending)…/, /^Revoke invite…/, /^Remove permanently…/];
  it('lists every action in order, disables those that apply to nobody with the reason, says how many, and opens the confirm sheet', async () => {
    mockFetch();
    renderWithProviders(<PeopleActions people={[P('a@example.com'), P('b@example.com', { enabled: false })]} capsEnforced />);
    await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
    const menu = screen.getByRole('menu');
    const all = within(menu).getAllByRole('menuitem');
    expect(all).toHaveLength(ORDER.length);
    all.forEach((x, i) => expect(x.textContent).toMatch(ORDER[i]));
    expect(within(menu).getByRole('menuitem', { name: /Suspend…/ })).not.toHaveAttribute('aria-disabled');
    expect(within(menu).getByRole('menuitem', { name: /Suspend…/ })).toHaveTextContent('Applies to 1 of 2');
    // nobody selected is invited or a viewer: those stay listed, greyed out with the reason they share
    const revoke = within(menu).getByRole('menuitem', { name: /Revoke invite…/ });
    expect(revoke).toHaveAttribute('aria-disabled', 'true');
    expect(revoke).toHaveTextContent('Already accepted the invite.');
    expect(within(menu).getByRole('menuitem', { name: /Resend invite/ })).toHaveAttribute('aria-disabled', 'true');
    expect(within(menu).getByRole('menuitem', { name: /Remove Admin Center access…/ })).toHaveTextContent('Has no Admin Center access.');
    expect(all.filter((x) => x.getAttribute('aria-disabled') === 'true').map((x) => x.textContent)).toEqual([
      expect.stringMatching(/^Remove Admin Center access…/), expect.stringMatching(/^Resend invite/), expect.stringMatching(/^Revoke invite…/)]);
    // choosing a disabled item does nothing (the menu stays open)
    await userEvent.click(revoke);
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Remove permanently…/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Remove b@example.com permanently');
    expect(screen.getByText(/Skipped \(1\)/)).toBeInTheDocument();
  });
  it('per state: suspended can Restore or Remove; active can Suspend but not Restore; sign-in off gets Finish suspending', async () => {
    mockFetch();
    // [label, disabled reason or null] for every item, in order
    const items = async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
      const n = within(screen.getByRole('menu')).getAllByRole('menuitem').map((x) => [x.firstElementChild?.textContent, x.getAttribute('aria-disabled') ? x.lastElementChild?.textContent : null]);
      await userEvent.keyboard('{Escape}');
      return n;
    };
    const enabled = (n: Awaited<ReturnType<typeof items>>) => n.filter(([, d]) => d === null).map(([l]) => l);
    const r1 = renderWithProviders(<PeopleActions people={[P('s@example.com', { enabled: false, access: 'suspended' })]} capsEnforced />);
    const sus = await items();
    expect(sus.map(([l]) => l)).toEqual(['Give view-only access', 'Remove Admin Center access…', 'Resend invite', 'Restore access…', 'Suspend…', 'Revoke invite…', 'Remove permanently…']);
    expect(enabled(sus)).toEqual(['Restore access…', 'Remove permanently…']);
    expect(Object.fromEntries(sus)).toMatchObject({ 'Give view-only access': 'Suspended. Restore access first.', 'Suspend…': 'Already suspended.', 'Resend invite': 'Already accepted the invite.' });
    r1.unmount();
    const r2 = renderWithProviders(<PeopleActions people={[P('a@example.com', { access: 'active' })]} capsEnforced />);
    const active = await items();
    expect(enabled(active)).toEqual(['Give view-only access', 'Suspend…']);
    expect(Object.fromEntries(active)).toMatchObject({ 'Restore access…': 'Not suspended.', 'Remove permanently…': 'Suspend first. Remove is only for suspended people.' });
    r2.unmount();
    const r3 = renderWithProviders(<PeopleActions people={[P('o@example.com', { enabled: false, access: 'signin_off' })]} capsEnforced />);
    const off = enabled(await items());
    expect(off).toContain('Finish suspending…');
    expect(off).toContain('Restore access…');
    r3.unmount();
    // an invited person: Resend and Revoke apply, Restore doesn't
    const r4 = renderWithProviders(<PeopleActions people={[P('i@example.com', { status: 'FORCE_CHANGE_PASSWORD', access: 'invited' })]} capsEnforced />);
    const inv = await items();
    expect(enabled(inv)).toEqual(['Give view-only access', 'Resend invite', 'Revoke invite…']);
    expect(Object.fromEntries(inv)).toMatchObject({ 'Suspend…': "Hasn't accepted the invite. Revoke it instead." });
    r4.unmount();
    // the console admin: no menu, just the reason
    renderWithProviders(<PeopleActions people={[P('boss@example.com', { console: 'admin' })]} capsEnforced />);
    expect(screen.queryByRole('button', { name: 'Actions' })).toBeNull();
    expect(screen.getByText("That's the admin (set at deploy).")).toBeInTheDocument();
  });
});
