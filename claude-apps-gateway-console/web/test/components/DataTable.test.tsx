import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, test } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ColumnDef } from '@tanstack/react-table';
import { DataTable, type TableSelection } from '@/components/DataTable';
import { renderWithProviders } from '../utils';

type Row = { name: string; n: number };
const data: Row[] = [{ name: 'b', n: 20 }, { name: 'a', n: 5 }, { name: 'c', n: 10 }];
const columns: ColumnDef<Row, unknown>[] = [
  { id: 'name', accessorKey: 'name', header: 'Name' },
  { id: 'n', accessorKey: 'n', header: 'N' },
];

const firstRowCells = () => within(screen.getAllByRole('rowgroup')[1]).getAllByRole('row')[0].querySelectorAll('td');

describe('DataTable', () => {
  test('text header click sorts ascending, then descending (aria-sort)', async () => {
    renderWithProviders(<DataTable<Row> data={data} columns={columns} />);
    const th = screen.getByRole('columnheader', { name: 'Name' });
    expect(th).toHaveAttribute('aria-sort', 'none');
    await userEvent.click(th);
    expect(th).toHaveAttribute('aria-sort', 'ascending');
    expect(firstRowCells()[0].textContent).toBe('a');
    await userEvent.click(th);
    expect(th).toHaveAttribute('aria-sort', 'descending');
    expect(firstRowCells()[0].textContent).toBe('c');
  });

  test('numeric header sorts descending first (largest on top), then ascending', async () => {
    renderWithProviders(<DataTable<Row> data={data} columns={columns} />);
    const th = screen.getByRole('columnheader', { name: 'N' });
    await userEvent.click(th);
    expect(th).toHaveAttribute('aria-sort', 'descending');
    expect(firstRowCells()[1].textContent).toBe('20');
    await userEvent.click(th);
    expect(th).toHaveAttribute('aria-sort', 'ascending');
    expect(firstRowCells()[1].textContent).toBe('5');
  });

  test('Columns chooser toggles a column', async () => {
    renderWithProviders(<DataTable<Row> data={data} columns={columns} columnChooser />);
    expect(screen.getAllByRole('columnheader')).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: /Columns/ }));
    const group = screen.getByRole('group', { name: 'Visible columns' });
    const boxes = within(group).getAllByRole('checkbox');
    expect(boxes).toHaveLength(2);
    await userEvent.click(within(group).getByLabelText('N'));
    expect(screen.getAllByRole('columnheader')).toHaveLength(1);
    expect(screen.getByRole('columnheader', { name: 'Name' })).toBeInTheDocument();
  });

  describe('at scale: 5,000 rows', () => {
    const many: Row[] = Array.from({ length: 5000 }, (_, i) => ({ name: `p${String(i).padStart(4, '0')}`, n: i }));
    const Loc = () => { const l = useLocation(); return <output data-testid="loc">{l.search}</output>; };
    const pagerText = () => screen.getByText(/ of 5,000$/).textContent;
    test('pager counts use thousands separators', () => {
      renderWithProviders(<DataTable<Row> data={many} columns={columns} />);
      expect(pagerText()).toBe('1–25 of 5,000');
      expect(screen.getByText('/ 200')).toBeInTheDocument();
    });
    test('urlState: page, sort, search and rows per page live in the URL and are read back from it', async () => {
      renderWithProviders(<><DataTable<Row> data={many} columns={columns} urlState="" searchable="Search…" searchFn={(r, s) => r.name.includes(s)} /><Loc /></>);
      await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
      await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
      expect(screen.getByTestId('loc').textContent).toBe('?page=3');
      expect(pagerText()).toBe('51–75 of 5,000');
      await userEvent.click(screen.getByRole('columnheader', { name: 'N' }));
      expect(screen.getByTestId('loc').textContent).toBe('?sort=-n'); // a new sort starts at page 1
      expect(firstRowCells()[1].textContent).toBe('4999');
      await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Rows per page' }), '100');
      expect(screen.getByTestId('loc').textContent).toBe('?sort=-n&rows=100');
      await userEvent.type(screen.getByRole('searchbox', { name: 'Search' }), 'p49');
      expect(new URLSearchParams(screen.getByTestId('loc').textContent!).get('q')).toBe('p49');
    });
    test('urlState: coming back to the URL restores the same view (Back from a row, reload, shared link)', () => {
      renderWithProviders(<DataTable<Row> data={many} columns={columns} urlState="" />, { route: '/?page=3&sort=-n&rows=50' });
      expect(screen.getByText(/ of 5,000$/).textContent).toBe('101–150 of 5,000');
      expect(firstRowCells()[1].textContent).toBe(String(4999 - 100));
      expect(screen.getByRole('columnheader', { name: 'N' })).toHaveAttribute('aria-sort', 'descending');
    });
    test('a prefix keeps two tables on one page apart', async () => {
      renderWithProviders(<><DataTable<Row> data={many} columns={columns} urlState="caps-" /><Loc /></>, { route: '/?page=7' });
      await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
      expect(screen.getByTestId('loc').textContent).toBe('?page=7&caps-page=2');
    });
    test('new data (a background refresh) keeps the page; a shorter list shows its last page, never an empty one', async () => {
      function T() { const [d, setD] = useState(many); return <><DataTable<Row> data={d} columns={columns} /><button type="button" onClick={() => setD(many.map((r) => ({ ...r })))}>refresh</button><button type="button" onClick={() => setD(many.slice(0, 60))}>shrink</button></>; }
      renderWithProviders(<T />);
      for (let k = 0; k < 4; k++) await userEvent.click(screen.getByRole('button', { name: 'Next page' }));
      expect(pagerText()).toBe('101–125 of 5,000');
      await userEvent.click(screen.getByRole('button', { name: 'refresh' }));
      expect(pagerText()).toBe('101–125 of 5,000');
      await userEvent.click(screen.getByRole('button', { name: 'shrink' }));
      expect(screen.getByText(/ of 60$/).textContent).toBe('51–60 of 60');
    });
  });

  test('empty data → "No rows"', () => {
    renderWithProviders(<DataTable<Row> data={[]} columns={columns} />);
    expect(screen.getByText('No rows')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });
  test('selection: row boxes, select-all on the page, disabled rows keep their reason, clicks on boxes do not open the row', async () => {
    let opened = 0;
    function T() {
      const [sel, setSel] = useState<Set<string>>(new Set());
      const selection: TableSelection<Row> = { selected: sel, onChange: setSel, rowId: (r) => r.name, label: (r) => r.name, canSelect: (r) => (r.name === 'a' ? 'locked' : true) };
      return <><DataTable<Row> data={data} columns={columns} selection={selection} rowHref={() => { opened++; return '/'; }} /><output>{[...sel].sort().join(',')}</output></>;
    }
    renderWithProviders(<T />);
    const out = () => document.querySelector('output')!.textContent;
    expect(screen.getByRole('checkbox', { name: 'Select a' })).toBeDisabled();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select b' }));
    expect(out()).toBe('b');
    expect(opened).toBe(0);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all rows on this page' }));
    expect(out()).toBe('b,c');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all rows on this page' }));
    expect(out()).toBe('');
  });
});

// A sort the reader can't see is a sort they can't trust: the column the list is sorted by is always shown, and the
// Columns menu says why it can't be hidden (a page's "Rank by" sorts by columns that are hidden by default).
describe('DataTable · the sorted column stays visible', () => {
  type R = { name: string; spend: number; tokens: number };
  const rows: R[] = [{ name: 'a', spend: 3, tokens: 10 }, { name: 'b', spend: 9, tokens: 5 }];
  const cols: ColumnDef<R, unknown>[] = [
    { id: 'name', header: 'Name', accessorKey: 'name' },
    { id: 'spend', header: 'Spend', accessorKey: 'spend' },
    { id: 'tokens', header: 'Tokens', accessorKey: 'tokens' },
  ];
  beforeEach(() => localStorage.clear());
  test('sorting by a hidden column (from the URL) shows it; the Columns box for it is locked with a reason', () => {
    renderWithProviders(<DataTable<R> id="t-sort" urlState="" columnChooser data={rows} columns={cols} defaultHidden={['tokens']} />, { route: '/?sort=-tokens' });
    expect(screen.getByRole('columnheader', { name: 'Tokens' })).toHaveAttribute('aria-sort', 'descending');
    fireEvent.click(screen.getByRole('button', { name: /Columns/ }));
    const box = within(screen.getByRole('group', { name: 'Visible columns' })).getByRole('checkbox', { name: 'Tokens' });
    expect(box).toBeChecked();
    expect(box).toBeDisabled();
    expect(box.closest('label')).toHaveAttribute('title', expect.stringMatching(/sorted by this column/));
    // the others can still be hidden
    expect(within(screen.getByRole('group', { name: 'Visible columns' })).getByRole('checkbox', { name: 'Spend' })).toBeEnabled();
  });
  test('without that sort, a column hidden by default stays hidden', () => {
    renderWithProviders(<DataTable<R> id="t-sort2" urlState="" columnChooser data={rows} columns={cols} defaultHidden={['tokens']} />);
    expect(screen.queryByRole('columnheader', { name: 'Tokens' })).toBeNull();
  });
});
