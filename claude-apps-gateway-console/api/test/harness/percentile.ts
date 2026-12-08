// Single source of the percentile definition used by the L2 layer: the Insights evaluator's pct() and the
// accuracy tests both call this, so "p50" means exactly one thing on both sides of an assertion.
/** Nearest-rank percentile: sorted[ceil(p/100 · n) − 1]. NaN for an empty input. */
export function nearestRank(values: number[], p: number): number {
  const n = values.length;
  if (n === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(n, Math.max(1, Math.ceil((p / 100) * n)));
  return sorted[rank - 1];
}
