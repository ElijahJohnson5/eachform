// The evaluator against the shared fixtures (protocol/fixtures/expressions/), which the renderer
// and the host SDK assert too.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { toDecimal, toNumber } from './exact-decimal.ts';
import { evaluate, isFilled, resolveBinding, test } from './expression-eval.ts';
import type { EvalScope, EvalValue } from './expression-eval.ts';
import type { Condition, Expression } from './generated/types.ts';
import { requestDay } from './request-day.ts';

interface EvalCase {
  readonly name: string;
  readonly scope: EvalScope;
  readonly expression?: Expression;
  readonly value?: EvalValue;
  readonly condition?: Condition;
  readonly holds?: boolean;
}

/** The evaluation cases every implementation asserts. */
export function evaluationCases(): readonly EvalCase[] {
  const url = new URL('../../../protocol/fixtures/expressions/evaluate.json', import.meta.url);
  const fixture: { cases: EvalCase[] } = JSON.parse(readFileSync(url, 'utf8'));
  return fixture.cases;
}

describe('expression fixtures', () => {
  const cases = evaluationCases();
  const expressions = cases.filter((fixture) => fixture.condition === undefined);
  const conditions = cases.filter((fixture) => fixture.condition !== undefined);
  it.each(expressions.map((fixture) => [fixture.name, fixture] as const))('%s', (_, fixture) => {
    expect(evaluate(fixture.expression ?? null, fixture.scope)).toStrictEqual(fixture.value);
  });
  it.each(conditions.map((fixture) => [fixture.name, fixture] as const))('%s', (_, fixture) => {
    expect(fixture.condition && test(fixture.condition, fixture.scope)).toBe(fixture.holds);
  });
});

describe('bindings', () => {
  it('never reads the prototype chain', () => {
    const scope: EvalScope = { data: { view: {} }, slot: {} };
    expect(resolveBinding('data.view.constructor', scope)).toBeNull();
    expect(resolveBinding('data.view.__proto__', scope)).toBeNull();
  });
});

describe('exact decimals', () => {
  it('reads exponent forms', () => {
    expect(toDecimal(1e-7)).toStrictEqual({ mantissa: 1n, scale: 7 });
    expect(toDecimal(1.5e3)).toStrictEqual({ mantissa: 1500n, scale: 0 });
    expect(toDecimal(Number.NaN)).toBeNull();
  });

  it('turns tiny results back into numbers', () => {
    expect(toNumber({ mantissa: -15n, scale: 9 })).toBe(-1.5e-8);
    expect(toNumber({ mantissa: 0n, scale: 3 })).toBe(0);
  });
});

describe('isFilled', () => {
  it('treats null, empty text and unchecked as empty, and zero as filled', () => {
    expect([null, undefined, '', false].map(isFilled)).toStrictEqual([false, false, false, false]);
    expect([0, 'x', true].map(isFilled)).toStrictEqual([true, true, true]);
  });
});

describe('requestDay', () => {
  const instant = Date.UTC(2026, 11, 5, 3, 0, 0);
  it('is the UTC day without a zone', () => {
    expect(requestDay(instant)).toStrictEqual({ today: '2026-12-05', timeZone: 'UTC' });
  });

  it("is the zone's day with one", () => {
    expect(requestDay(instant, 'America/Los_Angeles')).toStrictEqual({
      today: '2026-12-04',
      timeZone: 'America/Los_Angeles',
    });
  });

  it('falls back to UTC for an unknown zone', () => {
    expect(requestDay(instant, 'Mars/Olympus')).toStrictEqual({
      today: '2026-12-05',
      timeZone: 'UTC',
    });
  });
});
