import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Connect, detectOs } from '@/pages/public/Connect';

const info = { bootstrapUrl: 'https://gw.example.com/user/bootstrap', publicUrl: 'https://gw.example.com', hosted: true };

describe('public connect page', () => {
  it('detects desktop systems and ignores phones', () => {
    expect(detectOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('mac');
    expect(detectOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
    expect(detectOs('Mozilla/5.0 (X11; Linux x86_64)')).toBe('linux');
    expect(detectOs('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')).toBeNull();
    expect(detectOs('', 'macOS')).toBe('mac');
  });

  it('preselects the detected system, walks through every step, and switches between macOS and Windows', async () => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', configurable: true });
    render(<Connect info={info} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Connect Claude Desktop' })).toBeInTheDocument();
    const mac = screen.getByRole('tab', { name: /macOS/ });
    expect(mac).toHaveAttribute('aria-selected', 'true');
    expect(mac).toHaveTextContent('This computer');
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent?.replace(/^Step \d+: /, ''))).toEqual([
      'Install Claude Desktop', 'Download the gateway profile', 'Open the profile', 'Install it in System Settings', 'Restart Claude Desktop and sign in',
    ]);
    expect(screen.getByRole('link', { name: /Download the profile/ })).toHaveAttribute('href', '/connect/claude-gateway.mobileconfig');

    await userEvent.click(screen.getByRole('tab', { name: /Windows/ }));
    expect(screen.getByRole('tab', { name: /Windows/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('link', { name: /Download the settings file/ })).toHaveAttribute('href', '/connect/claude-gateway.reg');
    expect(screen.getByText(/allow this app to make changes/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /Using Linux/ }));
    expect(screen.getByText(/sudo tee \/etc\/claude-desktop\/managed-settings.json/)).toBeInTheDocument();
  });

  it('pins a step tracker that jumps to a step and ticks off the download', async () => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', configurable: true });
    render(<Connect info={info} />);
    const tracker = screen.getByRole('navigation', { name: 'Setup steps' });
    const items = Array.from(tracker.querySelectorAll('button'));
    expect(items.map((b) => b.textContent?.replace(/^\d/, ''))).toEqual(['Step 1: Install', 'Step 2: Download', 'Step 3: Add to Windows', 'Step 4: Sign in']);
    expect(items[0]).toHaveAttribute('aria-current', 'step');

    await userEvent.click(items[2]);
    expect(items[2]).toHaveAttribute('aria-current', 'step');
    expect(screen.getByRole('heading', { level: 3, name: /Add it to Windows/ })).toHaveFocus();

    await userEvent.click(screen.getByRole('link', { name: /Download the settings file/ }));
    expect(items[1]).toHaveTextContent('(done)');
    expect(screen.getByRole('heading', { level: 3, name: /Download the settings file\s*\(done\)/ })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('tab', { name: /macOS/ }));
    const mac = Array.from(screen.getByRole('navigation', { name: 'Setup steps' }).querySelectorAll('button'));
    expect(mac).toHaveLength(5);
    expect(mac[0]).toHaveAttribute('aria-current', 'step');
    expect(mac.some((b) => b.textContent?.includes('(done)'))).toBe(false);
  });

  it('arrow keys move between the system tabs', async () => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', configurable: true });
    render(<Connect info={info} />);
    const win = screen.getByRole('tab', { name: /Windows/ });
    expect(win).toHaveAttribute('aria-selected', 'true');
    win.focus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(screen.getByRole('tab', { name: /macOS/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('explains itself when no gateway is configured', () => {
    render(<Connect info={null} />);
    expect(screen.getByRole('heading', { name: "Setup isn't available" })).toBeInTheDocument();
  });
});
