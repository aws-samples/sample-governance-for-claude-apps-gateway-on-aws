// Logs' Person column cut emails at the end, so ruby.ueda.306 and ruby.ueda.198 both read
// "ruby.ueda.3…" or worse. The part before @ stays whole; the domain is what gets cut.
import { describe, expect, test } from 'vitest';
import { render } from '@testing-library/react';
import { LogEmail } from '@/pages/activity/Logs';

describe('LogEmail', () => {
  test('keeps the part before @ in its own non-shrinking span, the domain in one that truncates', () => {
    const { container } = render(<LogEmail email="ruby.ueda.306@scale.example.com" />);
    const [local, domain] = Array.from(container.querySelectorAll('span > span'));
    expect(local.textContent).toBe('ruby.ueda.306'); expect(local.className).toMatch(/shrink-0/);
    expect(domain.textContent).toBe('@scale.example.com'); expect(domain.className).toMatch(/truncate/); expect(domain.className).not.toMatch(/shrink-0/);
  });
  test('something that is not an email shows as it is', () => {
    const { container } = render(<LogEmail email="service-account" />);
    expect(container.textContent).toBe('service-account');
  });
});
