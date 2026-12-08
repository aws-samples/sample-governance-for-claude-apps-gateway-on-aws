// The Person page's event lists stop at what the API sends (200 recent, 50 denied). A busy person had 300+ events a
// day in the scale test; the list stopped at 200 without saying so.
import { describe, expect, test } from 'vitest';
import { screen } from '@testing-library/react';
import { EventList, type Ev } from '@/components/EventList';
import { renderWithProviders } from '../utils';

const events = (n: number): Ev[] => Array.from({ length: n }, (_, i) => ({ ts: new Date(Date.UTC(2026, 10, 5, 12, 0, n - i)).toISOString(), evt: 'inference', request_id: `r${i}`, path: '/v1/messages', status: 200, ms: 900 }) as Ev);

describe('EventList at its limit', () => {
  test('a full list says older events may exist and links to Logs for them', () => {
    renderWithProviders(<EventList events={events(200)} more={{ limit: 200, href: '/activity/logs?user=ade%40example.com&range=7d' }} />);
    expect(screen.getByText(/Newest 200 shown; there may be older ones in this range\./)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'All of them in Logs →' })).toHaveAttribute('href', '/activity/logs?user=ade%40example.com&range=7d');
  });
  test('a shorter list is the whole range: no such line', () => {
    renderWithProviders(<EventList events={events(37)} more={{ limit: 200, href: '/activity/logs' }} />);
    expect(screen.queryByText(/Newest 200 shown/)).toBeNull();
  });
});
