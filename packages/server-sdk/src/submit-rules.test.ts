// The host SDK's submit checks against the shared form-rule fixtures
// (protocol/fixtures/expressions/form-rules.json), which the renderer asserts too: the same
// fields are hidden (their values ignored) and the same ones required.

import { readFileSync } from 'node:fs';

import type { FormNode, UiNode, UiTree } from '@eachform/protocol';
import type { EvalObject, RequestDay } from '@eachform/protocol/values';
import { describe, expect, it } from 'vitest';

import type { JsonValue } from './json-data.ts';
import { bindsToday, panelNow } from './request-day.ts';
import { InvalidValues } from './submit-problems.ts';
import { checkSubmission } from './submit-values.ts';

interface RulesCase {
  readonly name: string;
  readonly scope: { data: EvalObject; slot: EvalObject; now?: RequestDay };
  readonly children: UiNode[];
  readonly values: Record<string, JsonValue>;
  readonly hidden: readonly string[];
  readonly required: readonly string[];
}

const url = new URL('../../../protocol/fixtures/expressions/form-rules.json', import.meta.url);
const parsed: { cases: RulesCase[] } = JSON.parse(readFileSync(url, 'utf8'));
const cases = parsed.cases.map((entry) => [entry.name, entry] as const);

const empty = (value: JsonValue | undefined): boolean =>
  value === undefined || value === null || value === '' || value === false;

function formOf(children: UiNode[]): FormNode {
  return {
    type: 'form',
    id: 'f',
    submit: { createRecord: { collection: 'c', set: {} } },
    children,
  };
}

/** A value that fills in a field of each type. */
const FILLED: Readonly<Record<string, JsonValue>> = {
  checkbox: true,
  moneyInput: 100,
  dateInput: '2026-01-01',
};

/** The node type of field `name` among `nodes`. */
function typeOf(nodes: readonly UiNode[], name: string): string {
  for (const node of nodes) {
    if ('name' in node && node.name === name) return node.type;
    const children =
      node.type === 'stack'
        ? node.children
        : node.type === 'when'
          ? [node.then, ...(node.else ? [node.else] : [])]
          : [];
    const found = typeOf(children, name);
    if (found !== '') return found;
  }
  return '';
}

/** The field errors a submit gives, or `[]` when it is accepted. */
function errorsOf(check: () => unknown): readonly { field: string; message: string }[] {
  try {
    check();
  } catch (error) {
    if (error instanceof InvalidValues) return error.errors;
    throw error;
  }
  return [];
}

describe('form rule fixtures on the server', () => {
  it.each(cases)('%s', (_, fixture) => {
    const form = formOf(fixture.children);
    const rules = { slot: fixture.scope.slot, now: fixture.scope.now };
    const missing = fixture.required.filter((name) => empty(fixture.values[name]));
    const errors = errorsOf(() => checkSubmission(form, fixture.values, fixture.scope.data, rules));
    expect(errors).toStrictEqual(
      missing.map((field) => ({ field, message: 'This field is required.' })),
    );
    // Filling in what is required, the hidden fields are ignored and nothing else is refused.
    const filled = { ...fixture.values };
    for (const name of missing)
      filled[name] = FILLED[typeOf(fixture.children, name)] ?? 'filled in';
    const checked = checkSubmission(form, filled, fixture.scope.data, rules);
    expect([...checked.hidden].toSorted()).toStrictEqual(fixture.hidden);
    expect(Object.keys(checked.values).filter((name) => fixture.hidden.includes(name))).toEqual([]);
  });
});

const tree = (root: UiNode): UiTree => ({ protocol: 1, data: {}, root });

describe('panelNow', () => {
  it('finds now.today anywhere in a tree', () => {
    expect(
      bindsToday(tree({ type: 'text', value: { days: ['2026-01-01', { bind: 'now.today' }] } })),
    ).toBe(true);
    expect(bindsToday(tree({ type: 'text', value: 'Hello' }))).toBe(false);
  });

  it('adds nothing to a tree that does not read it', () => {
    const context = { tenantId: 't', actor: { id: 'u', roles: [] } };
    expect(panelNow(tree({ type: 'text', value: 'Hello' }), context)).toEqual({});
  });
});
