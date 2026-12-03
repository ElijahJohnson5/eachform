import { describe, expect, it } from 'vitest';

import { formatCents, formatDay, roleLabel, statusLabel } from './format.ts';

describe('format', () => {
  it('formats integer cents as dollars', () => {
    expect(formatCents(500_000)).toBe('$5,000.00');
    expect(formatCents(500_001)).toBe('$5,000.01');
    expect(formatCents(0)).toBe('$0.00');
  });

  it('formats calendar days without a time-zone shift', () => {
    expect(formatDay('2026-12-01')).toBe('Dec 1, 2026');
  });

  it('labels statuses and roles', () => {
    expect(statusLabel('in_progress')).toBe('In progress');
    expect(roleLabel('supervisor')).toBe('Supervisor');
  });
});
