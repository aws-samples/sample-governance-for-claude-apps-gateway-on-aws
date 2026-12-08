import { describe, expect, test, vi } from 'vitest';
import { act, fireEvent, screen } from '@testing-library/react';
import { CommandPalette } from '@/shell/CommandPalette';
import { q, renderWithProviders, type MockQuery } from '../utils';

// /users is mocked per test; /config stays loading (the palette reads it through useQuery + api, never resolved here).
let users: MockQuery<unknown> = q(undefined);
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  useApi: vi.fn((path: string) => (path === '/users' ? users : q(undefined))),
  api: vi.fn(() => new Promise(() => {})),
}));
vi.mock('@/lib/models', () => ({ useModelCatalog: () => ({ models: null }) }));

const open = () => act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true })); });
const type = (text: string) => fireEvent.change(screen.getByPlaceholderText(/Jump to a page/), { target: { value: text } });
const people = (n: number) => ({ users: Array.from({ length: n }, (_, i) => ({ sub: `sub-${String(i).padStart(4, '0')}`, email: `mateo.${i}@example.com` })) });

describe('CommandPalette at directory scale', () => {
  test('empty query: pages only, no one listed per person (5,000 people used to be 5,000 items)', () => {
    users = q(people(5000));
    renderWithProviders(<CommandPalette />);
    open();
    expect(screen.queryByText('mateo.0@example.com')).toBeNull();
    expect(document.querySelectorAll('[cmdk-item]').length).toBeLessThan(60);
    expect(document.querySelectorAll('[cmdk-item]').length).toBeGreaterThan(15);
  });
  test('typed: the first 8 matches and one item handing the rest to People search', () => {
    users = q(people(5000));
    renderWithProviders(<CommandPalette />);
    open(); type('mateo');
    expect(screen.getAllByText(/^mateo\.\d+@example\.com$/)).toHaveLength(8);
    expect(screen.getByText('See all 5,000 matches in People')).toBeInTheDocument();
  });
  test('while the people list is still loading it says so, not "No matches"', () => {
    users = q(undefined);
    renderWithProviders(<CommandPalette />);
    open(); type('mateo');
    expect(screen.getByRole('status')).toHaveTextContent('Looking up people…');
    expect(screen.queryByText('No matches')).toBeNull();
  });
  test('if the list can\'t be read, it says people can\'t be searched', () => {
    users = q(undefined, { error: new Error('502') });
    renderWithProviders(<CommandPalette />);
    open(); type('mateo');
    expect(screen.getByRole('status')).toHaveTextContent("Couldn't load people to search.");
  });
});
