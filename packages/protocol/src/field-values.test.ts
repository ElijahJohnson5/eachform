import { describe, expect, it } from 'vitest';

import {
  VALUE_TEXT,
  compareFieldValues,
  currencyDigits,
  formatCalendarDate,
  formatInstant,
  formatMoney,
  instantToLocalInput,
  isCalendarDate,
  isUtcInstant,
  kindValueProblem,
  localInputToInstant,
  minorToDecimal,
  moneyInputText,
  parseMoney,
  referenceChoices,
  storedKindProblem,
} from './field-values.ts';

// ICU versions differ in the space before AM/PM.
const text = (zone: string): string =>
  formatInstant('2026-12-05T13:45:00.000Z', 'en-US', zone).replaceAll(/\s/gu, ' ');

describe('calendar dates and instants', () => {
  it('accepts real days only', () => {
    expect(isCalendarDate('2026-02-28')).toBe(true);
    expect(isCalendarDate('2024-02-29')).toBe(true);
    expect(isCalendarDate('2026-02-29')).toBe(false);
    expect(isCalendarDate('1900-02-29')).toBe(false);
    expect(isCalendarDate('2000-02-29')).toBe(true);
    expect(isCalendarDate('2026-04-31')).toBe(false);
    expect(isCalendarDate('0000-01-01')).toBe(false);
    expect(isCalendarDate('2026-1-01')).toBe(false);
    expect(isCalendarDate('2026-01-01T00:00:00.000Z')).toBe(false);
    expect(isCalendarDate(20_260_101)).toBe(false);
  });

  it('accepts the one UTC instant form', () => {
    expect(isUtcInstant('2026-12-05T13:45:00.000Z')).toBe(true);
    expect(isUtcInstant('2026-12-05T13:45:00Z')).toBe(false);
    expect(isUtcInstant('2026-12-05T13:45:00.000+01:00')).toBe(false);
    expect(isUtcInstant('2026-12-05T24:00:00.000Z')).toBe(false);
    expect(isUtcInstant('2026-02-30T10:00:00.000Z')).toBe(false);
  });

  it('formats a date without shifting it across time zones', () => {
    expect(formatCalendarDate('2026-03-01', 'en-US')).toBe('Mar 1, 2026');
    expect(formatCalendarDate('0099-12-31', 'en-US')).toBe('Dec 31, 99');
    expect(formatCalendarDate('not a date', 'en-US')).toBe('');
  });

  it('formats an instant in a time zone', () => {
    expect(text('UTC')).toBe('Dec 5, 2026, 1:45 PM');
    expect(text('Asia/Tokyo')).toBe('Dec 5, 2026, 10:45 PM');
  });

  it('converts datetime-local values to UTC and back', () => {
    const instant = localInputToInstant('2026-07-04T09:30');
    expect(instant).toBeDefined();
    expect(isUtcInstant(instant)).toBe(true);
    expect(instantToLocalInput(instant)).toBe('2026-07-04T09:30');
    expect(localInputToInstant('2026-02-30T09:30')).toBeUndefined();
    expect(localInputToInstant('2026-07-04 09:30')).toBeUndefined();
    expect(localInputToInstant('2026-07-04T25:00')).toBeUndefined();
  });
});

describe('money', () => {
  it('knows minor digits per currency', () => {
    expect(currencyDigits('USD')).toBe(2);
    expect(currencyDigits('JPY')).toBe(0);
    expect(currencyDigits('BHD')).toBe(3);
  });

  it('writes minor units as exact decimals', () => {
    expect(minorToDecimal(125_050, 2)).toBe('1250.50');
    expect(minorToDecimal(5, 2)).toBe('0.05');
    expect(minorToDecimal(-5, 2)).toBe('-0.05');
    expect(minorToDecimal(1234, 0)).toBe('1234');
    // Beyond float precision of the major amount, still exact.
    expect(minorToDecimal(9_007_199_254_740_991, 2)).toBe('90071992547409.91');
  });

  it('formats localized, never through floats', () => {
    expect(formatMoney(125_050, 'USD', 'en-US')).toBe('$1,250.50');
    expect(formatMoney(125_050, 'EUR', 'de-DE')).toBe('1.250,50 €');
    expect(formatMoney(1250, 'JPY', 'en-US')).toBe('¥1,250');
    expect(formatMoney(-199, 'USD', 'en-US')).toBe('-$1.99');
    expect(formatMoney(9_007_199_254_740_991, 'USD', 'en-US')).toBe('$90,071,992,547,409.91');
  });

  it('parses what people type into minor units', () => {
    expect(parseMoney('1,250.50', 'USD', 'en-US')).toEqual({ minor: 125_050 });
    expect(parseMoney('$1,250.5', 'USD', 'en-US')).toEqual({ minor: 125_050 });
    expect(parseMoney('0.07', 'USD', 'en-US')).toEqual({ minor: 7 });
    expect(parseMoney('.5', 'USD', 'en-US')).toEqual({ minor: 50 });
    expect(parseMoney('-3', 'USD', 'en-US')).toEqual({ minor: -300 });
    expect(parseMoney('1.250,50', 'EUR', 'de-DE')).toEqual({ minor: 125_050 });
    expect(parseMoney('1250', 'JPY', 'en-US')).toEqual({ minor: 1250 });
    expect(parseMoney('0', 'USD', 'en-US')).toEqual({ minor: 0 });
  });

  it('refuses text that is not an amount, or too precise', () => {
    expect(parseMoney('', 'USD', 'en-US')).toEqual({ problem: VALUE_TEXT.amount });
    expect(parseMoney('abc', 'USD', 'en-US')).toEqual({ problem: VALUE_TEXT.amount });
    expect(parseMoney('1.2.3', 'USD', 'en-US')).toEqual({ problem: VALUE_TEXT.amount });
    expect(parseMoney('1.005', 'USD', 'en-US')).toEqual({ problem: VALUE_TEXT.decimals(2) });
    expect(parseMoney('12.5', 'JPY', 'en-US')).toEqual({ problem: VALUE_TEXT.decimals(0) });
    expect(parseMoney('99999999999999999', 'USD', 'en-US')).toEqual({
      problem: VALUE_TEXT.amount,
    });
  });

  it('round-trips the input text', () => {
    expect(moneyInputText(125_050, 'USD', 'en-US')).toBe('1250.50');
    expect(moneyInputText(125_050, 'EUR', 'de-DE')).toBe('1250,50');
    expect(parseMoney(moneyInputText(125_050, 'EUR', 'de-DE'), 'EUR', 'de-DE')).toEqual({
      minor: 125_050,
    });
  });
});

describe('references', () => {
  it('takes string ids and their names, first occurrence, labels falling back to ids', () => {
    expect(
      referenceChoices(
        [
          { id: 'u1', name: 'Ada' },
          { id: 'u2' },
          { id: 'u1', name: 'Again' },
          { id: 3, name: 'Number' },
          { id: '', name: 'Empty' },
          'not an object',
        ],
        'id',
        'name',
      ),
    ).toEqual([
      { value: 'u1', label: 'Ada' },
      { value: 'u2', label: 'u2' },
    ]);
    expect(referenceChoices(undefined, 'id', 'name')).toEqual([]);
  });

  it('reads own members only', () => {
    const inherited: unknown = Object.create({ id: 'proto' });
    expect(referenceChoices([inherited], 'id', 'name')).toEqual([]);
  });
});

describe('kindValueProblem', () => {
  const choices = [{ value: 'u1', label: 'Ada' }];

  it('checks each kind', () => {
    expect(kindValueProblem({ type: 'dateInput' }, '2026-01-31')).toBeUndefined();
    expect(kindValueProblem({ type: 'dateInput' }, '2026-02-31')).toBe(VALUE_TEXT.date);
    expect(kindValueProblem({ type: 'dateTimeInput' }, '2026-01-31T10:00:00.000Z')).toBeUndefined();
    expect(kindValueProblem({ type: 'dateTimeInput' }, '2026-01-31')).toBe(VALUE_TEXT.dateTime);
    const money = { type: 'moneyInput', currency: 'USD', min: 0, max: 100_000 } as const;
    expect(kindValueProblem(money, 500)).toBeUndefined();
    expect(kindValueProblem(money, 5.5)).toBe(VALUE_TEXT.amount);
    expect(kindValueProblem(money, '500')).toBe(VALUE_TEXT.amount);
    expect(kindValueProblem(money, -1, [], 'en-US')).toBe('Enter $0.00 or more.');
    expect(kindValueProblem(money, 100_001, [], 'en-US')).toBe('Enter $1,000.00 or less.');
    expect(kindValueProblem({ type: 'textArea' }, 'x'.repeat(2000))).toBeUndefined();
    expect(kindValueProblem({ type: 'textArea' }, 'x'.repeat(2001))).toBe(VALUE_TEXT.tooLong(2000));
    expect(kindValueProblem({ type: 'textArea', maxLength: 3 }, '😀😀😀')).toBeUndefined();
    expect(kindValueProblem({ type: 'textArea' }, 3)).toBe(VALUE_TEXT.text);
    expect(kindValueProblem({ type: 'referenceSelect' }, 'u1', choices)).toBeUndefined();
    expect(kindValueProblem({ type: 'referenceSelect' }, 'u2', choices)).toBe(VALUE_TEXT.choose);
    // No options resolved: nothing is accepted (fail closed).
    expect(kindValueProblem({ type: 'referenceSelect' }, 'u1')).toBe(VALUE_TEXT.choose);
  });
});

describe('storedKindProblem', () => {
  it('checks dates and instants of stored records', () => {
    expect(storedKindProblem({ type: 'string', kind: 'date' }, '2026-02-28')).toBeUndefined();
    expect(storedKindProblem({ type: 'string', kind: 'date' }, '2026-02-30')).toBeDefined();
    expect(storedKindProblem({ type: 'string', kind: 'dateTime' }, '2026-02-28')).toBeDefined();
    expect(storedKindProblem({ type: 'string' }, 'anything')).toBeUndefined();
  });
});

describe('compareFieldValues', () => {
  it('orders values of one type, others last', () => {
    const sorted = ['2026-03-01', undefined, '2026-01-15', 7, '2025-12-31'].toSorted((a, b) =>
      compareFieldValues(a, b),
    );
    expect(sorted).toEqual([7, '2025-12-31', '2026-01-15', '2026-03-01', undefined]);
  });

  it('orders choices by their declared order', () => {
    const order = ['low', 'normal', 'high'];
    expect(
      ['high', 'gone', 'low', 'normal'].toSorted((a, b) => compareFieldValues(a, b, order)),
    ).toEqual(['low', 'normal', 'high', 'gone']);
  });

  it('orders booleans false first', () => {
    expect([true, false].toSorted((a, b) => compareFieldValues(a, b))).toEqual([false, true]);
  });
});
