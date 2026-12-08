// Bulk decisions on the client: a selection larger than the API's 25 goes in parts, one after
// another, with progress after each; a part that fails as a whole is reported against each of its requests and the
// rest still go.
import { describe, expect, test, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { Providers } from '../utils';
const send = vi.hoisted(() => vi.fn());
vi.mock('@/lib/drafts', async (orig) => ({ ...(await orig<typeof import('@/lib/drafts')>()), apiSend: send }));
import { BULK_DECIDE_CHUNK, useBulkDecide } from '@/lib/quota';

describe('useBulkDecide', () => {
  test('sends 60 requests as 25, 25 and 10, reports progress, and carries on past a failed part', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `id-${i}`);
    send.mockImplementation(async (_m: string, _p: string, b: { ids: string[] }) => {
      if (b.ids[0] === 'id-25') throw new Error('timed out');
      return { results: b.ids.map((id) => ({ id, ok: true })), decided: b.ids.length, notDecided: 0 };
    });
    const progress: number[] = [];
    const { result } = renderHook(() => useBulkDecide(), { wrapper: ({ children }) => <Providers>{children}</Providers> });
    let out: Awaited<ReturnType<typeof result.current.run>> = [];
    await act(async () => { out = await result.current.run(ids, { outcome: 'denied', note: 'No.' }, (n) => progress.push(n)); });
    expect(BULK_DECIDE_CHUNK).toBe(25);
    expect(send.mock.calls.map((c) => [c[0], c[1], c[2].ids.length, c[2].outcome, c[2].note])).toEqual([['POST', '/requests/decide', 25, 'denied', 'No.'], ['POST', '/requests/decide', 25, 'denied', 'No.'], ['POST', '/requests/decide', 10, 'denied', 'No.']]);
    expect(progress).toEqual([25, 50, 60]);
    expect(out.map((r) => r.id)).toEqual(ids);
    expect(out.filter((r) => !r.ok).map((r) => r.id)).toEqual(ids.slice(25, 50));
    expect(out[30]).toMatchObject({ ok: false, code: 'error', message: expect.stringContaining('timed out') });
  });
});
