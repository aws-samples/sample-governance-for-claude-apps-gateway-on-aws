import { describe, expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { LEGACY_PATHS, legacyTarget } from '@/lib/legacy';

/** Same as main.tsx: old route (+ query) → its new home, replacing the history entry. */
function LegacyRedirect() {
  const loc = useLocation();
  return <Navigate to={legacyTarget(loc.pathname, loc.search)} replace />;
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc" data-location={loc.pathname + loc.search + loc.hash} />;
}

const NEW_ROUTES = [
  '/', '/activity/health', '/activity/logs', '/access/people', '/access/people/:sub', '/access/policies', '/access/policies/:i', '/access/sign-in', '/access/network',
  '/clients/apps', '/clients/rollout', '/clients/telemetry', '/spend/models', '/spend/models/:id', '/spend/usage', '/spend/limits', '/spend/cost',
  '/platform/deployment', '/platform/security', '/platform/admin-api', '/platform/config',
];

function App({ from }: { from: string }) {
  return (
    <MemoryRouter initialEntries={[from]}>
      <LocationProbe />
      <Routes>
        {NEW_ROUTES.map((p) => <Route key={p} path={p} element={<div data-route={p} />} />)}
        {LEGACY_PATHS.map((p) => <Route key={p} path={p} element={<LegacyRedirect />} />)}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </MemoryRouter>
  );
}

const CASES: Array<[string, string]> = [
  ['/monitoring', '/activity/health'],
  ['/monitoring?range=7d', '/activity/health?range=7d'],
  ['/users?filter=never', '/access/people?filter=never'],
  ['/policies?policy=0&tab=surfaces', '/access/policies/0#desktop'],
  ['/settings?tab=history', '/platform/deployment'],
  ['/client-experience', '/access/policies/0#clients'],
  ['/client-experience?policy=1&tab=tools', '/access/policies/1#tools'],
  ['/nope', '/'],
];

describe('legacy redirects through <Routes>', () => {
  for (const [from, to] of CASES) {
    test(`${from} → ${to}`, () => {
      render(<App from={from} />);
      expect(screen.getByTestId('loc')).toHaveAttribute('data-location', to);
    });
  }
  test('a new route renders without redirecting', () => {
    render(<App from="/spend/usage?range=7d" />);
    expect(screen.getByTestId('loc')).toHaveAttribute('data-location', '/spend/usage?range=7d');
    expect(document.querySelector('[data-route="/spend/usage"]')).not.toBeNull();
  });
});
