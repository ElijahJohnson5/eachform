import { describe, expect, it } from 'vitest';

import { ms, quantile, summarize } from './stats.ts';

describe('latency summaries', () => {
  it('uses nearest rank on (n - 1) * q, like the Phase 0 sandbox benchmark', () => {
    const sorted = Array.from({ length: 101 }, (_, i) => i);
    expect(quantile(sorted, 0.5)).toBe(50);
    expect(quantile(sorted, 0.95)).toBe(95);
    expect(quantile(sorted, 0.99)).toBe(99);
    expect(quantile([], 0.5)).toBe(0);
    expect(quantile([7], 0.99)).toBe(7);
  });

  it('summarizes without reordering the input', () => {
    const samples = [3, 1, 2];
    const summary = summarize(samples);
    expect(summary).toEqual({ n: 3, p50: 2, p95: 3, p99: 3, max: 3, mean: 2 });
    expect(samples).toEqual([3, 1, 2]);
    expect(summarize([]).n).toBe(0);
    expect(ms(1.234)).toBe('1.23');
  });
});
