// Action sequences on page forms (ADR-0018): the protocol checks that concern `steps` (tree
// semantics, resolution consistency and step outcomes in submit answers). Run only on
// schema-valid values; mirrors crates/protocol/src/sequence.rs.

import { canonicalize } from './canonical.ts';

type JsonObject = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);

function bindPath(expression: unknown): string | undefined {
  if (!isObject(expression)) return undefined;
  const path = expression['bind'];
  return typeof path === 'string' ? path : undefined;
}

/**
 * The `ui-tree` rules of a form's `steps`: alone on its form, unique step ids, at most one
 * transition, of one of the tree's record sources, to a state not among its `from`, and every
 * binding of an action step naming a declared data key or (through `checkFormBinding`) a field
 * of the form.
 */
export function checkFormSteps(
  data: JsonObject,
  scope: { readonly id: string },
  submit: JsonObject,
  checkFormBinding: (value: unknown) => void,
): void {
  const { id } = scope;
  for (const other of ['saveRecord', 'createRecord', 'thenAction']) {
    if (Object.hasOwn(submit, other)) throw new Error(`form \`${id}\` has steps and \`${other}\``);
  }
  const ids = new Set<string>();
  let transitions = 0;
  for (const step of list(submit['steps'])) {
    if (!isObject(step)) continue;
    const stepId = String(step['id']);
    if (ids.has(stepId)) throw new Error(`form \`${id}\` has two steps \`${stepId}\``);
    ids.add(stepId);
    const transition = step['transition'];
    if (isObject(transition)) {
      transitions += 1;
      if (transitions > 1) throw new Error(`form \`${id}\` has more than one transition`);
      const record = String(transition['record']);
      const source = Object.hasOwn(data, record) ? data[record] : undefined;
      if (!isObject(source) || !Object.hasOwn(source, 'record')) {
        throw new Error(
          `form \`${id}\` step \`${stepId}\` moves \`${record}\`, which is not a record source`,
        );
      }
      if (list(transition['from']).includes(transition['to'])) {
        throw new Error(`form \`${id}\` step \`${stepId}\` moves to one of its own from states`);
      }
    }
    const action = step['action'];
    const input = isObject(action) && isObject(action['input']) ? action['input'] : {};
    for (const value of Object.values(input)) {
      const path = bindPath(value);
      if (path?.startsWith('data.') === true) {
        const key = path.split('.')[1] ?? '';
        if (!Object.hasOwn(data, key)) {
          throw new Error(`binding \`${path}\` names undeclared data key \`${key}\``);
        }
      }
      checkFormBinding(value);
    }
  }
}

/**
 * A form's resolved `steps` are the tree's steps in order: each transition with the record its
 * record source reads (the panel's data entry), each action by name.
 */
export function checkResolvedSteps(
  submit: JsonObject,
  resolved: JsonObject,
  records: ReadonlyMap<string, JsonObject>,
  data: JsonObject,
  at: string,
): void {
  const steps = list(submit['steps']);
  const done = list(resolved['steps']);
  if (steps.length !== done.length) throw new Error(`${at}.steps differ from the tree's form`);
  for (const [index, step] of steps.entries()) {
    const out = done[index];
    if (!isObject(step) || !isObject(out) || out['id'] !== step['id']) {
      throw new Error(`${at}.steps[${index}] differs from the tree's step`);
    }
    const transition = step['transition'];
    if (isObject(transition)) {
      const key = String(transition['record']);
      const request = records.has(key) ? data[key] : undefined;
      const read = isObject(request) ? request['record'] : undefined;
      if (read === undefined || canonicalize(read) !== canonicalize(out['transition'])) {
        throw new Error(`${at}.steps[${index}].transition is not the record its source reads`);
      }
    } else {
      const action = isObject(step['action']) ? step['action']['name'] : undefined;
      if (out['action'] !== action) {
        throw new Error(`${at}.steps[${index}].action differs from the tree's step`);
      }
    }
  }
}

/** The actions a form's action steps call. */
export function stepActions(submit: JsonObject): string[] {
  const names: string[] = [];
  for (const step of list(submit['steps'])) {
    const action = isObject(step) ? step['action'] : undefined;
    if (isObject(action)) names.push(String(action['name']));
  }
  return names;
}

/** Step outcomes with unique ids; their states in order. */
function stepStates(steps: unknown): unknown[] {
  const ids = new Set<unknown>();
  const states: unknown[] = [];
  for (const step of list(steps)) {
    const outcome = isObject(step) ? step : {};
    if (ids.has(outcome['id'])) {
      throw new Error(`step \`${String(outcome['id'])}\` is listed twice`);
    }
    ids.add(outcome['id']);
    const state = outcome['state'];
    if (Object.hasOwn(outcome, 'code') && state !== 'failed' && state !== 'unknown') {
      throw new Error(`step \`${String(outcome['id'])}\` has a code but is not failed or unknown`);
    }
    states.push(state);
  }
  return states;
}

/**
 * `submit-problem`: `outcome` and `steps` exactly with `sequence_incomplete`; `unresolved`
 * exactly when a step is `unknown`, otherwise a succeeded and a failed step (`partial`).
 */
export function checkProblemSteps(details: JsonObject, code: unknown): void {
  const sequence = code === 'sequence_incomplete';
  if (
    sequence !== Object.hasOwn(details, 'steps') ||
    sequence !== Object.hasOwn(details, 'outcome')
  ) {
    throw new Error('`outcome` and `steps` are present exactly with sequence_incomplete');
  }
  if (!sequence) return;
  const states = stepStates(details['steps']);
  const unresolved = states.includes('unknown');
  if ((details['outcome'] === 'unresolved') !== unresolved) {
    throw new Error('a sequence is `unresolved` exactly when a step is `unknown`');
  }
  if (!unresolved && !(states.includes('succeeded') && states.includes('failed'))) {
    throw new Error('a `partial` sequence has a succeeded and a failed step');
  }
}

/** `submit-response`: step ids unique, every step `succeeded`. */
export function checkResponseSteps(response: unknown): void {
  const states = stepStates(isObject(response) ? response['steps'] : undefined);
  if (states.some((state) => state !== 'succeeded')) {
    throw new Error('a submit-response lists only succeeded steps');
  }
}
