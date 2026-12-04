/**
 * Client-side validation of action sequences (ADR-0018), as `validate.ts` validates the rest:
 * a page form's `submit.steps` (`ui-tree` schema and semantic rules), and the `steps` of a
 * `submit-response` and of a `sequence_incomplete` `submit-problem`. The primitive checks come
 * from `validate.ts` (passed in, so there is no import cycle); they throw its `Invalid`.
 */

import {
  DATA_KEY_PATTERN,
  FIELD_NAME_PATTERN,
  FORM_BIND_PATH_PATTERN,
  LIMITS,
  PRIMITIVE_NAME_PATTERN,
  PROBLEM_CODE_PATTERN,
} from './protocol.ts';
import type { Literal } from './protocol.ts';

type PlainObject = Readonly<Record<string, unknown>>;

/** Step ids (`ui-tree` `stepId`). */
const STEP_ID_PATTERN = /^[a-z][A-Za-z0-9]*$/;
const MAX_STEPS = 4;

/** The primitive checks of `validate.ts`. */
export interface StepChecks {
  readonly fail: (
    code: 'bad_scope' | 'duplicate_id' | 'too_many_items',
    path: string,
    message: string,
  ) => never;
  readonly object: (value: unknown, path: string, what: string) => PlainObject;
  readonly array: (value: unknown, path: string, what: string) => readonly unknown[];
  readonly keys: (
    raw: PlainObject,
    path: string,
    required: readonly string[],
    optional: readonly string[],
  ) => void;
  readonly patterned: (value: unknown, path: string, pattern: RegExp, maxLength: number) => string;
  readonly optionValue: (value: unknown, path: string) => string;
  readonly literal: (value: unknown, path: string) => Literal;
  /** A `data.*` / `slot.*` binding whose data key the tree declares. */
  readonly binding: (value: PlainObject, path: string) => { bind: string };
  readonly isPlainObject: (value: unknown) => value is PlainObject;
  readonly actionInput: <T>(
    value: unknown,
    path: string,
    check: (item: unknown, at: string) => T,
  ) => Record<string, T>;
}

export type StepValue = Literal | { bind: string };

export type SubmitStep =
  | {
      readonly id: string;
      readonly transition: {
        readonly record: string;
        readonly field: string;
        readonly from: string[];
        readonly to: string;
      };
    }
  | {
      readonly id: string;
      readonly action: { readonly name: string; readonly input: Record<string, StepValue> };
    };

function bounded(
  checks: StepChecks,
  value: unknown,
  path: string,
  what: string,
): readonly unknown[] {
  const list = checks.array(value, path, what);
  if (list.length < 1 || list.length > MAX_STEPS) {
    checks.fail('too_many_items', path, `1 to ${MAX_STEPS} ${what}`);
  }
  return list;
}

/**
 * A form's `steps`: each a transition of one of the tree's record sources (`recordKeys`) or a
 * host action whose input binds literals, `data.*`/`slot.*` or the form's own `fields`; ids
 * unique; at most one transition, never to one of its own `from` states.
 */
export function formSteps(
  checks: StepChecks,
  value: unknown,
  path: string,
  recordKeys: ReadonlySet<string>,
  fields: ReadonlySet<string>,
): SubmitStep[] {
  const ids = new Set<string>();
  let transitions = 0;
  return bounded(checks, value, path, 'steps').map((entry, index) => {
    const at = `${path}/${index}`;
    const raw = checks.object(entry, at, 'step');
    const id = checks.patterned(raw['id'], `${at}/id`, STEP_ID_PATTERN, 32);
    if (ids.has(id)) checks.fail('duplicate_id', `${at}/id`, 'step ids are unique in a form');
    ids.add(id);
    if (raw['transition'] !== undefined) {
      checks.keys(raw, at, ['id', 'transition'], []);
      transitions += 1;
      if (transitions > 1) checks.fail('bad_scope', at, 'a form has at most one transition');
      const where = `${at}/transition`;
      const move = checks.object(raw['transition'], where, 'transition');
      checks.keys(move, where, ['record', 'field', 'from', 'to'], []);
      const record = checks.patterned(move['record'], `${where}/record`, DATA_KEY_PATTERN, 64);
      if (!recordKeys.has(record)) {
        checks.fail(
          'bad_scope',
          `${where}/record`,
          "a transition moves one of the tree's record sources",
        );
      }
      const field = checks.patterned(
        move['field'],
        `${where}/field`,
        FIELD_NAME_PATTERN,
        LIMITS.maxNameLength,
      );
      const states = checks.array(move['from'], `${where}/from`, 'from');
      if (states.length < 1 || states.length > 16) {
        checks.fail('too_many_items', `${where}/from`, '1 to 16 from states');
      }
      const from = states.map((state, i) => checks.optionValue(state, `${where}/from/${i}`));
      if (new Set(from).size !== from.length) {
        checks.fail('duplicate_id', `${where}/from`, 'from states are unique');
      }
      const to = checks.optionValue(move['to'], `${where}/to`);
      if (from.includes(to)) {
        checks.fail('bad_scope', `${where}/to`, 'a transition moves to a state not among its from');
      }
      return { id, transition: { record, field, from, to } };
    }
    checks.keys(raw, at, ['id', 'action'], []);
    const where = `${at}/action`;
    const call = checks.object(raw['action'], where, 'action');
    checks.keys(call, where, ['name', 'input'], []);
    const name = checks.patterned(
      call['name'],
      `${where}/name`,
      PRIMITIVE_NAME_PATTERN,
      LIMITS.maxPrimitiveNameLength,
    );
    const input = checks.actionInput(call['input'], `${where}/input`, (item, spot): StepValue => {
      if (!checks.isPlainObject(item)) return checks.literal(item, spot);
      const bind = item['bind'];
      if (typeof bind === 'string' && FORM_BIND_PATH_PATTERN.test(bind)) {
        checks.keys(item, spot, ['bind'], []);
        if (!fields.has(bind.slice('form.'.length))) {
          checks.fail('bad_scope', `${spot}/bind`, "form.* binds name one of the form's fields");
        }
        return { bind };
      }
      return checks.binding(item, spot);
    });
    return { id, action: { name, input } };
  });
}

export interface StepOutcome {
  readonly id: string;
  readonly kind: 'transition' | 'action';
  readonly state: 'succeeded' | 'failed' | 'unknown' | 'pending';
  readonly code?: string;
}

const KINDS: ReadonlySet<unknown> = new Set(['transition', 'action']);
const STATES: ReadonlySet<unknown> = new Set(['succeeded', 'failed', 'unknown', 'pending']);

/** `steps` of a submit answer: 1 to 4 step outcomes with unique ids. */
export function stepOutcomes(checks: StepChecks, value: unknown, path: string): StepOutcome[] {
  const ids = new Set<string>();
  return bounded(checks, value, path, 'steps').map((entry, index) => {
    const at = `${path}/${index}`;
    const raw = checks.object(entry, at, 'step');
    checks.keys(raw, at, ['id', 'kind', 'state'], ['code']);
    const id = checks.patterned(raw['id'], `${at}/id`, STEP_ID_PATTERN, 32);
    if (ids.has(id)) checks.fail('duplicate_id', `${at}/id`, 'step ids are unique');
    ids.add(id);
    const { kind, state } = raw;
    if (!KINDS.has(kind)) checks.fail('bad_scope', `${at}/kind`, 'kind is transition or action');
    if (!STATES.has(state)) {
      checks.fail('bad_scope', `${at}/state`, 'state is succeeded, failed, unknown or pending');
    }
    const code =
      raw['code'] === undefined
        ? undefined
        : checks.patterned(raw['code'], `${at}/code`, PROBLEM_CODE_PATTERN, 64);
    if (code !== undefined && state !== 'failed' && state !== 'unknown') {
      checks.fail('bad_scope', `${at}/code`, 'only a failed or unknown step has a code');
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked against KINDS/STATES
    return (code === undefined ? { id, kind, state } : { id, kind, state, code }) as StepOutcome;
  });
}

/**
 * The sequence members of a `submit-problem`: `outcome` and `steps` exactly with
 * `sequence_incomplete`; `unresolved` exactly when a step is `unknown`, otherwise a succeeded
 * and a failed step.
 */
export function problemSteps(
  checks: StepChecks,
  raw: PlainObject,
  code: string,
): { outcome: 'partial' | 'unresolved'; steps: StepOutcome[] } | undefined {
  const sequence = code === 'sequence_incomplete';
  if (sequence !== Object.hasOwn(raw, 'steps') || sequence !== Object.hasOwn(raw, 'outcome')) {
    checks.fail(
      'bad_scope',
      '/steps',
      'outcome and steps are present exactly with sequence_incomplete',
    );
  }
  if (!sequence) return undefined;
  const steps = stepOutcomes(checks, raw['steps'], '/steps');
  const outcome = raw['outcome'];
  if (outcome !== 'partial' && outcome !== 'unresolved') {
    return checks.fail('bad_scope', '/outcome', 'outcome is partial or unresolved');
  }
  const states = new Set(steps.map((step) => step.state));
  if ((outcome === 'unresolved') !== states.has('unknown')) {
    checks.fail('bad_scope', '/outcome', 'a sequence is unresolved exactly when a step is unknown');
  }
  if (outcome === 'partial' && !(states.has('succeeded') && states.has('failed'))) {
    checks.fail('bad_scope', '/steps', 'a partial sequence has a succeeded and a failed step');
  }
  return { outcome, steps };
}
