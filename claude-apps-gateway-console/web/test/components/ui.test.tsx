import { describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Avatar, DeltaChip, Empty, Kpi, LegendPills, Provenance, StateChip, TopPeopleBars, Unavailable, UtilBar, ViewToggle } from '@/components/ui';
import { Gauge, ModelMixDonut } from '@/components/charts';
import { fmtMs } from '@/lib/format';
import { renderWithProviders } from '../utils';

describe('Kpi', () => {
  test('renders kicker, value, sub and the hint popover', async () => {
    render(<Kpi kicker="Model requests" value="530" sub="4 errors · 0 blocked" hint="/v1/messages calls in the audit log." />);
    expect(screen.getByText('Model requests')).toBeInTheDocument();
    expect(screen.getByText('530')).toBeInTheDocument();
    expect(screen.getByText('4 errors · 0 blocked')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'About this metric' }));
    const dlg = screen.getByRole('dialog');
    expect(within(dlg).getByText('/v1/messages calls in the audit log.')).toBeInTheDocument();
  });
});

describe('DeltaChip', () => {
  const chip = () => screen.getByText(/▲|▼|new|flat/).closest('span.chip') as HTMLElement;
  test('neutral up → grey ▲ 6%', () => {
    render(<DeltaChip value={530} prev={500} label="7d" neutral />);
    expect(screen.getByText('▲ 6%')).toBeInTheDocument();
    expect(chip().className).toContain('text-fg-3');
  });
  test('invert + up → bad', () => {
    render(<DeltaChip value={4} prev={2} label="7d" invert />);
    expect(screen.getByText('▲ 100%')).toBeInTheDocument();
    expect(chip().className).toContain('text-bad');
  });
  test('invert + down → ok', () => {
    render(<DeltaChip value={2} prev={4} label="7d" invert />);
    expect(screen.getByText('▼ 50%')).toBeInTheDocument();
    expect(chip().className).toContain('text-ok');
  });
  test('prev 0 and value > 0 → new', () => {
    render(<DeltaChip value={5} prev={0} label="7d" />);
    expect(screen.getByText('new')).toBeInTheDocument();
  });
  test('0 vs 0 → flat', () => {
    render(<DeltaChip value={0} prev={0} label="7d" />);
    expect(screen.getByText('— flat')).toBeInTheDocument();
  });
  test('prev null → renders nothing', () => {
    const { container } = render(<DeltaChip value={5} prev={null} label="7d" />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('StateChip', () => {
  test('true → On (ok)', () => {
    render(<StateChip state={true} />);
    expect(screen.getByText('On').className).toContain('text-ok');
  });
  test('false → Off', () => { render(<StateChip state={false} />); expect(screen.getByText('Off')).toBeInTheDocument(); });
  test("'enforced' → Enforced by the gateway", () => { render(<StateChip state="enforced" />); expect(screen.getByText('Enforced by the gateway')).toBeInTheDocument(); });
  test('undefined → Default', () => { render(<StateChip state={undefined} />); expect(screen.getByText('Default')).toBeInTheDocument(); });
});

describe('UtilBar', () => {
  test('0.5 → progressbar at 50', () => {
    render(<UtilBar value={0.5} label="Spend used" />);
    const bar = screen.getByRole('progressbar');
    expect(bar).toHaveAttribute('aria-valuenow', '50');
    expect(bar).toHaveAttribute('aria-label', 'Spend used');
    expect(screen.getByText('50%')).toBeInTheDocument();
  });
  test('1.2 → clamped to 100 with the overage shown in red', () => {
    render(<UtilBar value={1.2} label="Spend used" />);
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
    expect(screen.getByText('120%').className).toContain('text-bad');
  });
  test('null → unlimited, no progressbar', () => {
    render(<UtilBar value={null} label="Spend used" />);
    expect(screen.getByText('unlimited')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });
});

describe('Provenance', () => {
  test('opens a dialog with the recorded query; Escape closes it', async () => {
    const text = 'fields @timestamp | stats count()';
    render(<Provenance queries={[{ kind: 'insights', text, source: 'lg' }]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Data source and query' }));
    const dlg = screen.getByRole('dialog');
    expect(within(dlg).getByText(text)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('LegendPills', () => {
  const items = [{ key: 'a', label: 'A', color: '#111' }, { key: 'b', label: 'B', color: '#222' }, { key: 'c', label: 'C', color: '#333' }];
  test('all pressed when nothing is hidden; click calls onToggle; hidden → aria-pressed false', async () => {
    const onToggle = vi.fn();
    const { rerender } = render(<LegendPills items={items} hidden={[]} onToggle={onToggle} />);
    const pills = screen.getAllByRole('button');
    expect(pills).toHaveLength(3);
    for (const p of pills) expect(p).toHaveAttribute('aria-pressed', 'true');
    await userEvent.click(pills[0]);
    expect(onToggle).toHaveBeenCalledWith('a');
    rerender(<LegendPills items={items} hidden={['a']} onToggle={onToggle} />);
    expect(screen.getByRole('button', { name: 'A' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'B' })).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('ViewToggle', () => {
  test('radiogroup with Chart/Table radios; clicking Table calls onChange', async () => {
    const onChange = vi.fn();
    render(<ViewToggle value="chart" onChange={onChange} />);
    const group = screen.getByRole('radiogroup', { name: 'View' });
    const radios = within(group).getAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toEqual(['Chart', 'Table']);
    expect(radios[0]).toHaveAttribute('aria-checked', 'true');
    expect(radios[1]).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(radios[1]);
    expect(onChange).toHaveBeenCalledWith('table');
  });
});

describe('TopPeopleBars', () => {
  test('bar colour follows utilization (≥ 1 → bg-bad), All people link', () => {
    const rows = [
      { sub: 'u1', email: 'a@x', amount: 10, utilization: 1.0 },
      { sub: 'u2', email: 'b@x', amount: 5, utilization: 0.5 },
      { sub: 'u3', email: 'c@x', amount: 1, utilization: null },
    ];
    const { container } = renderWithProviders(<TopPeopleBars rows={rows} format={(n) => `$${n}`} allHref="/access/people" />);
    const bars = Array.from(container.querySelectorAll('ol > li > span[aria-hidden] > span')) as HTMLElement[];
    expect(bars).toHaveLength(3);
    expect(bars[0].className).toContain('bg-bad');
    expect(bars[1].className).toContain('bg-accent');
    expect(bars[2].className).toContain('bg-accent');
    expect(screen.getByRole('link', { name: 'All people →' })).toHaveAttribute('href', '/access/people');
    expect(screen.getByRole('link', { name: 'a@x' })).toHaveAttribute('href', '/access/people/u1');
  });
});

describe('Gauge', () => {
  test('aria-label carries the formatted value and target; no "alarm" wording', () => {
    render(<Gauge value={6624.9721} min={0} max={30000} target={15000} unit="" format={fmtMs} label="p95 latency" sub="Target 15 s" invert />);
    const img = screen.getByRole('img');
    const label = img.getAttribute('aria-label') ?? '';
    expect(label).toContain('6.62 s');
    expect(label).toContain('target');
    expect(label).not.toMatch(/alarm/i);
    expect(screen.getByText('Target 15 s')).toBeInTheDocument();
  });
  test('null value → "No requests in range"', () => {
    render(<Gauge value={null} min={0} max={10} target={2} unit="%" format={(v) => v.toFixed(1)} label="Error rate" sub="Last 7d" invert />);
    expect(screen.getByText('No requests in range')).toBeInTheDocument();
  });
  test('"target" is 12 px HTML (not SVG text that shrinks with the gauge), pushed outward from the marker', () => {
    const { container, unmount } = render(<Gauge value={1} min={0} max={30000} target={15000} unit="" format={fmtMs} label="p95 latency" sub="" />);
    expect(container.querySelector('svg text')).toBeNull();
    const top = container.querySelector('[data-gauge-target]') as HTMLElement;
    expect(top).toHaveTextContent('target');
    expect(top).toHaveClass('text-xs');
    expect(top.style.transform).toBe('translate(-50.0%, -100.0%)'); // marker at the top: label above it
    unmount();
    // 20% of the sweep: left of centre, so the label sits to the left of the marker
    render(<Gauge value={1} min={0} max={10} target={2} unit="%" label="Error rate" sub="" />);
    expect((document.querySelector('[data-gauge-target]') as HTMLElement).style.transform).toMatch(/^translate\(-99\.\d%, -5\d\.\d%\)$/);
  });
});

describe('ModelMixDonut / Avatar text sizes', () => {
  test('more than 6 models: share rings carry no text; every legend row shows its % in the column', () => {
    const items = Array.from({ length: 7 }, (_, i) => ({ id: `model-${i}`, label: `Model ${i}`, value: i === 0 ? 40 : 10 }));
    const { container } = render(<ModelMixDonut items={items} caption="tokens" />);
    const rows = container.querySelectorAll('ul li');
    expect(rows).toHaveLength(7);
    expect([...rows].map((r) => r.lastElementChild?.textContent)).toEqual(['40%', '10%', '10%', '10%', '10%', '10%', '10%']);
    for (const r of rows) expect(r.querySelector('svg text')).toBeNull();
    expect(rows[0].querySelector('svg[role=img]')).toHaveAttribute('aria-label', 'Model 0 40%');
  });
  test('avatar initials never go below 12 px', () => {
    const { container } = render(<><Avatar name="a@x-com.example" size={20} /><Avatar name="b@x-com.example" size={28} /><Avatar name="c@x-com.example" size={40} /></>);
    expect([...container.querySelectorAll('span')].map((s) => s.style.fontSize)).toEqual(['12px', '12px', '17px']);
  });
});

describe('Unavailable / Empty', () => {
  test('Unavailable shows title and reason badge', () => {
    render(<Unavailable title="Spend caps unavailable" reason="no_key" message="No admin key." />);
    expect(screen.getByText('Spend caps unavailable')).toBeInTheDocument();
    expect(screen.getByText('no_key')).toBeInTheDocument();
    expect(screen.getByText('No admin key.')).toBeInTheDocument();
  });
  test('Empty shows title', () => {
    render(<Empty title="No rows" detail="Nothing here" />);
    expect(screen.getByText('No rows')).toBeInTheDocument();
    expect(screen.getByText('Nothing here')).toBeInTheDocument();
  });
});
