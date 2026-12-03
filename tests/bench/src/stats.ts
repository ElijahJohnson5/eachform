/** Latency summaries for the benchmarks (nearest-rank percentiles, in milliseconds). */

export interface Summary {
  readonly n: number;
  readonly p50: number;
  readonly p95: number;
  readonly p99: number;
  readonly max: number;
  readonly mean: number;
}

/**
 * The q-quantile of ascending `sorted` by nearest rank on `(n - 1) * q` (the same rule as the
 * Phase 0 sandbox benchmark, so the tables compare). 0 for an empty list.
 */
export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.round((sorted.length - 1) * q);
  return sorted[Math.min(sorted.length - 1, Math.max(0, index))] ?? 0;
}

/** p50/p95/p99/max/mean of `samples` (not modified). */
export function summarize(samples: readonly number[]): Summary {
  const sorted = samples.toSorted((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    n: sorted.length,
    p50: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    p99: quantile(sorted, 0.99),
    max: sorted.at(-1) ?? 0,
    mean: sorted.length === 0 ? 0 : total / sorted.length,
  };
}

/** A value in ms with two decimals. */
export function ms(value: number): string {
  return value.toFixed(2);
}
