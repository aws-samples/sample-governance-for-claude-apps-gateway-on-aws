import type { ReactElement, ReactNode } from 'react';
import { render, type RenderOptions, type RenderResult } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AuthCtx } from '@/lib/auth-context';
import { ConfirmHost, Toaster } from '@/components/feedback';

/** QueryClient with retries off so error-path tests settle immediately. */
export const makeQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });

export function Providers({ children, route = '/', queryClient }: { children: ReactNode; route?: string; queryClient?: QueryClient }) {
  const qc = queryClient ?? makeQueryClient();
  return (
    <AuthCtx.Provider value={{ mode: 'local' }}>
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[route]}>{children}<ConfirmHost /><Toaster /></MemoryRouter>
      </QueryClientProvider>
    </AuthCtx.Provider>
  );
}

/** render() wrapped in QueryClientProvider + MemoryRouter(initialEntries=[route]) + AuthCtx { mode: 'local' }. */
export function renderWithProviders(ui: ReactElement, { route = '/', queryClient, ...opts }: { route?: string; queryClient?: QueryClient } & Omit<RenderOptions, 'wrapper'> = {}): RenderResult {
  return render(ui, { wrapper: ({ children }) => <Providers route={route} queryClient={queryClient}>{children}</Providers>, ...opts });
}

/**
 * Minimal UseQueryResult shape for mocked hooks: `q(data)` → success, `q(undefined, { error })` → error,
 * `q(undefined)` → loading. Pages only read data / error / isLoading / isFetching / errorUpdatedAt.
 */
export interface MockQuery<T> { data: T | undefined; error: Error | null; isLoading: boolean; isFetching: boolean; isError: boolean; isSuccess: boolean; errorUpdatedAt: number; refetch: () => Promise<void> }
export function q<T>(data: T | undefined, opts: { error?: Error | null; isLoading?: boolean } = {}): MockQuery<T> {
  const error = opts.error ?? null;
  const isLoading = opts.isLoading ?? (data === undefined && !error);
  return { data, error, isLoading, isFetching: false, isError: !!error, isSuccess: data !== undefined && !error, errorUpdatedAt: error ? 1 : 0, refetch: async () => {} };
}

/** Error-state query: `{ data: undefined, error }`. */
export const qError = <T,>(message = 'boom'): MockQuery<T> => q<T>(undefined, { error: new Error(message) });

/**
 * Build a `useApi(path)` replacement that serves fixtures by path. Unknown paths resolve to `{ data: undefined }`
 * (loading), or to the given `fallback`. Paths are matched on the leading segment before any `?`.
 */
export function useApiByPath(byPath: Record<string, MockQuery<unknown>>, fallback: MockQuery<unknown> = q(undefined)) {
  return (path: string) => byPath[path] ?? fallback;
}

/** Probe selector for the ErrorBox (red bordered box) — pages must render Unavailable / Empty instead. */
export const ERROR_BOX = '[class*="bg-bad/10"][class*="border-bad/30"]';

/** `prefers-reduced-motion: reduce` on → CountUp renders the final value immediately, framer-motion skips animation. */
export function setReducedMotion(on: boolean) {
  const mm = (query: string): MediaQueryList => ({
    matches: on && /prefers-reduced-motion/.test(query), media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  });
  Object.defineProperty(window, 'matchMedia', { writable: true, configurable: true, value: mm });
}
