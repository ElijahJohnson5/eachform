import { describe, expect, it } from 'vitest';

import { humanizeEnum } from './humanize.ts';
import { currencyDigits, formatMeasure, groupKeyLabel } from './summary-format.ts';

const number = { format: 'number' } as const;
const usd = { format: 'money', currency: 'USD' } as const;

describe('formatMeasure', () => {
  it('groups digits and keeps up to two decimals', () => {
    expect(formatMeasure(1284, number, false)).toEqual({ display: '1,284', exact: '1,284' });
    expect(formatMeasure(2.345, number, false).display).toBe('2.35');
    expect(formatMeasure(0, number, false).display).toBe('0');
  });

  it('shortens large numbers for the eye, never rounding up, and keeps the exact text', () => {
    expect(formatMeasure(4_299_999, number, false)).toEqual({
      display: '4.2M',
      exact: '4,299,999',
    });
  });

  it('shows money from minor units with the currency digits', () => {
    expect(formatMeasure(420_000, usd, false)).toEqual({
      display: '$4,200.00',
      exact: '$4,200.00',
    });
    expect(formatMeasure(4_200_050, usd, false)).toEqual({
      display: '$42,000.50',
      exact: '$42,000.50',
    });
    expect(formatMeasure(423_651_240, usd, false)).toEqual({
      display: '$4.2M',
      exact: '$4,236,512.40',
    });
    expect(formatMeasure(4200, { format: 'money', currency: 'JPY' }, false).display).toBe('¥4,200');
    expect(formatMeasure(-1250, usd, false).display).toBe('-$12.50');
  });

  it('marks lower bounds and reads them as "at least"', () => {
    expect(formatMeasure(1000, number, true)).toEqual({
      display: '1,000+',
      exact: 'At least 1,000',
    });
    expect(formatMeasure(420_000, usd, true).display).toBe('$4,200.00+');
  });

  it('shows a missing number as a dash, never as a bound', () => {
    expect(formatMeasure(null, usd, true)).toEqual({ display: '—', exact: 'Not available' });
  });

  it('falls back to the plain number for an unusable currency', () => {
    expect(currencyDigits('USD')).toBe(2);
    expect(currencyDigits('JPY')).toBe(0);
    expect(currencyDigits('U$')).toBeNull();
    expect(formatMeasure(1234, { format: 'money', currency: 'U$' }, false).display).toBe('1,234');
  });
});

describe('groupKeyLabel', () => {
  it('prefers the group options, then words, Yes/No and Not set', () => {
    expect(groupKeyLabel('open', { open: 'Open now' })).toBe('Open now');
    expect(groupKeyLabel('in_progress', undefined)).toBe('In progress');
    expect(groupKeyLabel(true, undefined)).toBe('Yes');
    expect(groupKeyLabel(false, { false: 'Not urgent' })).toBe('Not urgent');
    expect(groupKeyLabel(null, { null: 'x' })).toBe('Not set');
    expect(groupKeyLabel('', undefined)).toBe('Not set');
    expect(groupKeyLabel(12_000, undefined)).toBe('12,000');
    // Only the group's own options, never inherited members.
    expect(groupKeyLabel('toString', {})).toBe(humanizeEnum('toString'));
  });
});
