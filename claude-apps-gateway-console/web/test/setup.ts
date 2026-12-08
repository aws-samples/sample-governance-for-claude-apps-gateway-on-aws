import '@testing-library/jest-dom/vitest';
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';
import { resetFeedback } from '@/components/feedback';

afterEach(() => { cleanup(); resetFeedback(); });

// react-router 6.30 prints v7 future-flag advisories on every <MemoryRouter>; they are not test signal.
const warn = console.warn.bind(console);
// framer-motion likewise warns once when tests opt into prefers-reduced-motion (see utils.setReducedMotion).
const QUIET = ['React Router Future Flag Warning', 'You have Reduced Motion enabled'];
console.warn = (...args: unknown[]) => { if (typeof args[0] === 'string' && QUIET.some((s) => (args[0] as string).includes(s))) return; warn(...args); };

/* ---------- jsdom gaps (polyfilled here, never in src) ---------- */

// DetailLayout scroll-spy.
class IntersectionObserverStub {
  readonly root: Element | null = null;
  readonly rootMargin = '';
  readonly thresholds: ReadonlyArray<number> = [];
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] { return []; }
}
Object.defineProperty(globalThis, 'IntersectionObserver', { writable: true, configurable: true, value: IntersectionObserverStub });

// recharts ResponsiveContainer.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
Object.defineProperty(globalThis, 'ResizeObserver', { writable: true, configurable: true, value: ResizeObserverStub });

// useHashScroll / useSectionJump.
Element.prototype.scrollIntoView = () => {};

// framer-motion useReducedMotion. Tests may override `matches` via window.matchMedia = ...
const matchMedia = (q: string): MediaQueryList => ({
  matches: false, media: q, onchange: null,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  dispatchEvent: () => false,
});
Object.defineProperty(window, 'matchMedia', { writable: true, configurable: true, value: matchMedia });
