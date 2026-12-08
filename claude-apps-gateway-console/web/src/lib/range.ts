import { useSearchParams } from 'react-router-dom';

export const RANGES = ['1h', '6h', '24h', '7d', '30d'] as const;
export type Range = (typeof RANGES)[number];
/** Range length in hours (feeds chart `hours` for snapped x-axis ticks and window math). */
export const rangeHours = (r: Range): number => ({ '1h': 1, '6h': 6, '24h': 24, '7d': 168, '30d': 720 })[r];

/** Global time range lives in the URL (?range=24h) so every panel and every shared link agree. */
export function useRange(): { range: Range; setRange: (r: Range) => void } {
  const [sp, setSp] = useSearchParams();
  const raw = sp.get('range');
  const range = (RANGES as readonly string[]).includes(raw ?? '') ? (raw as Range) : '24h';
  return { range, setRange: (r) => { const n = new URLSearchParams(sp); n.set('range', r); setSp(n, { replace: true }); } };
}
