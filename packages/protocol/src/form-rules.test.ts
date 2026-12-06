// Form rules against the shared fixtures (protocol/fixtures/expressions/form-rules.json).

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { EvalObject, EvalScope } from './expression-eval.ts';
import { walkFormRules } from './form-rules.ts';
import type { UiNode } from './generated/types.ts';

interface RulesCase {
  readonly name: string;
  readonly scope: EvalScope;
  readonly children: readonly UiNode[];
  readonly values: EvalObject;
  readonly shown: readonly string[];
  readonly hidden: readonly string[];
  readonly required: readonly string[];
}

const url = new URL('../../../protocol/fixtures/expressions/form-rules.json', import.meta.url);
const parsed: { cases: RulesCase[] } = JSON.parse(readFileSync(url, 'utf8'));
const cases = parsed.cases.map((entry) => [entry.name, entry] as const);

describe('form rule fixtures', () => {
  it.each(cases)('%s', (_, fixture) => {
    const rules = walkFormRules(fixture.children, fixture.scope, (field) =>
      Object.hasOwn(fixture.values, field.name) ? (fixture.values[field.name] ?? null) : null,
    );
    expect(rules.shown).toStrictEqual(fixture.shown);
    expect([...rules.hidden].toSorted()).toStrictEqual(fixture.hidden);
    expect([...rules.required].toSorted()).toStrictEqual(fixture.required);
  });
});
