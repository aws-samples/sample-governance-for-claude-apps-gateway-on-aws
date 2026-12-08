import { describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { Sheet } from '@/components/ui';
import { CappedNote, confirmAction, notify, retryDelay, retryRead, stillRunning, StillReading, STILL_RUNNING_ASKS, SUCCESS_MS } from '@/components/feedback';
import { useWrite } from '@/lib/write';
import { renderWithProviders } from '../utils';

describe('confirm dialog', () => {
  it('locks while the action runs, shows a failure word for word, retries, then resolves', async () => {
    const user = userEvent.setup();
    let fail = true; let release!: () => void;
    const run = vi.fn(() => new Promise<void>((res, rej) => { release = () => (fail ? rej(new Error('held by someone else')) : res()); }));
    renderWithProviders(<div />);
    let result: boolean | undefined;
    act(() => { void confirmAction({ title: 'Remove cap?', body: 'They become unlimited.', confirmLabel: 'Remove cap', run }).then((r) => { result = r; }); });
    const dlg = await screen.findByRole('alertdialog', { name: 'Remove cap?' });
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Remove cap' }));
    expect(screen.getByRole('button', { name: 'Remove cap…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(dlg).toBeInTheDocument();
    await act(async () => { release(); });
    expect(await screen.findByRole('alert')).toHaveTextContent('held by someone else');
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await act(async () => { release(); });
    await waitFor(() => expect(result).toBe(true));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('Cancel and Escape resolve false without running', async () => {
    const user = userEvent.setup();
    const run = vi.fn(async () => {});
    renderWithProviders(<div />);
    let result: boolean | undefined;
    act(() => { void confirmAction({ title: 'Discard?', body: 'x', confirmLabel: 'Discard', run }).then((r) => { result = r; }); });
    await screen.findByRole('alertdialog');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(result).toBe(false));
    expect(run).not.toHaveBeenCalled();
  });
});

function Two() {
  const [a, setA] = useState(true); const [b, setB] = useState(true);
  return <><Sheet open={a} onClose={() => setA(false)} title="First"><p>one</p></Sheet><Sheet open={b} onClose={() => setB(false)} title="Second"><p>two</p></Sheet></>;
}
describe('Sheet', () => {
  it('Escape closes only the top-most panel', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Two />);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Second' })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'First' })).toBeInTheDocument();
  });

  it("can't close while busy", async () => {
    const user = userEvent.setup(); const onClose = vi.fn();
    renderWithProviders(<Sheet open busy onClose={onClose} title="Set a cap"><p>x</p></Sheet>);
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('asks before throwing away unsent input', async () => {
    const user = userEvent.setup(); const onClose = vi.fn();
    renderWithProviders(<Sheet open dirty="You entered $25.00 monthly for 2 people." onClose={onClose} title="Set a cap"><input aria-label="Amount" /></Sheet>);
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByRole('alertdialog', { name: 'Discard what you entered?' })).toHaveTextContent('$25.00 monthly for 2 people');
    await user.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await user.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe('notifications', () => {
  it('success fades after 6 s; failures stay', async () => {
    vi.useFakeTimers();
    try {
      renderWithProviders(<div />);
      act(() => { notify({ tone: 'ok', title: 'Caps set for 2 people' }); notify({ tone: 'bad', title: "Couldn't remove the cap", detail: 'gateway 500' }); });
      expect(screen.getByText(/Caps set for 2 people/)).toBeInTheDocument();
      act(() => { vi.advanceTimersByTime(SUCCESS_MS + 10); });
      expect(screen.queryByText(/Caps set for 2 people/)).not.toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent('gateway 500');
    } finally { vi.useRealTimers(); }
  });
});

function Writer({ run }: { run: () => Promise<string> }) {
  const w = useWrite({ run, refresh: ['/quotas'], success: (r) => ({ title: `done ${r}` }), failure: () => 'Save failed' });
  return <><button type="button" onClick={() => { w.run().catch(() => {}); w.run().catch(() => {}); }}>go</button>{w.busy && <span>busy</span>}{w.error && <span>err:{w.error}</span>}</>;
}
describe('useWrite', () => {
  it('ignores a second submit while pending and reports success', async () => {
    const user = userEvent.setup();
    const run = vi.fn(async () => 'ok');
    renderWithProviders(<Writer run={run} />);
    await user.click(screen.getByRole('button', { name: 'go' }));
    expect(await screen.findByText(/done ok/)).toBeInTheDocument();
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('keeps the error and notifies; never swallows it', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Writer run={async () => { throw new Error('version_conflict'); }} />);
    await user.click(screen.getByRole('button', { name: 'go' }));
    expect(await screen.findByText('err:version_conflict')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Save failed');
  });
});

describe('retryRead', () => {
  it('retries a failed read once, but never a timed-out audit-log query (it would take as long again)', () => {
    const timeout = Object.assign(new Error('502'), { status: 502, body: { error: 'InsightsTimeout', message: 'still running after 25 s' } });
    const other = Object.assign(new Error('502'), { status: 502, body: { error: 'error' } });
    expect(retryRead(0, other)).toBe(true);
    expect(retryRead(1, other)).toBe(false);
    expect(retryRead(0, timeout)).toBe(false);
  });
  it('a 30-day query still running (202) is asked again every 3 s until it is done, up to the limit', () => {
    const running = Object.assign(new Error('202'), { status: 202, body: { error: 'InsightsPending', pending: true, retryAfterMs: 3000, message: 'Still reading 30 days of audit logs (started 21 s ago). This fills in when it\'s done.' } });
    expect(retryRead(0, running)).toBe(true);
    expect(retryRead(STILL_RUNNING_ASKS - 1, running)).toBe(true);
    expect(retryRead(STILL_RUNNING_ASKS, running)).toBe(false);
    expect(retryDelay(3, running)).toBe(3000);
    expect(retryDelay(3, new Error('x'))).toBe(8000);
    expect(stillRunning(running)).toBe(true);
    expect(stillRunning(Object.assign(new Error('202'), { status: 202, body: {} }))).toBe(false);
  });
  it('CappedNote says some people may be missing when a part CloudWatch cut at 500 series can’t be split further, and nothing otherwise', () => {
    const { rerender } = renderWithProviders(<CappedNote capped={{ queries: 3, seriesLimit: 500 }} />);
    expect(screen.getByRole('note')).toHaveTextContent('at most 500 series per telemetry query. This view asks in parts so that everyone is counted, but 3 queries still reached that in a part that can\'t be split further');
    rerender(<CappedNote capped={undefined} />);
    expect(screen.queryByRole('note')).toBeNull();
  });
  it('StillReading says what the page waits for, and nothing otherwise', () => {
    const running = Object.assign(new Error('202'), { status: 202, body: { pending: true, message: 'Still reading 30 days of audit logs (started 21 s ago). This fills in when it\'s done.' } });
    const { rerender } = renderWithProviders(<StillReading reason={running} />);
    expect(screen.getByRole('status')).toHaveTextContent('Still reading 30 days of audit logs (started 21 s ago)');
    rerender(<StillReading reason={new Error('boom')} />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});
