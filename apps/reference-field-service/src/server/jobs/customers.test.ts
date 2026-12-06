import { describe, expect, it } from 'vitest';

import { customersOf } from './customers.ts';

describe('customersOf', () => {
  it('counts each customer’s jobs and finds their next open one', () => {
    expect(
      customersOf([
        { customerName: 'Rooftop Co', status: 'completed', scheduledFor: '2026-01-02' },
        { customerName: 'Acme Plaza', status: 'scheduled', scheduledFor: '2026-03-04' },
        { customerName: 'Rooftop Co', status: 'in_progress', scheduledFor: '2026-02-01' },
        { customerName: 'Acme Plaza', status: 'scheduled', scheduledFor: '2026-02-20' },
      ]),
    ).toEqual([
      { name: 'Acme Plaza', jobs: 2, open: 2, next: '2026-02-20' },
      { name: 'Rooftop Co', jobs: 2, open: 1, next: '2026-02-01' },
    ]);
    expect(customersOf([])).toEqual([]);
  });
});
