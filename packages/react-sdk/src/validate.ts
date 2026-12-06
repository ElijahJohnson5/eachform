/**
 * Client-side validation of slot responses, panels, UI trees and submit answers (ADR-0007 §5:
 * "validated twice").
 *
 * The host server validates every tree before sending it; the renderer validates again so a bug
 * or a compromised server response can never reach React as anything but inert text. This is a
 * small hand-written validator on purpose: Ajv would multiply the browser bundle and compiles
 * validators with `new Function`, which a strict CSP forbids.
 *
 * It accepts exactly what `@eachform/protocol` accepts for a parsed document: the `schema` stage
 * of `protocol/schemas/{ui-tree,slot-response,feature-record,submit-response,submit-problem}`
 * (closed objects, enums, patterns, string, array and map bounds) and the `semantic` stage (node
 * count and depth, condition depth, declared data keys, canonical tree size, unique panels,
 * panel data keys, forms, fields, lists, buttons and record sources, records and problem
 * members). `conformance.test.ts` runs it over every shared protocol fixture. Results carry a
 * stable `code` and a JSON-pointer-like `path`, never data values.
 */

import { isCalendarDate } from '@eachform/protocol/values';
import type { RequestDay } from '@eachform/protocol/values';

import { collectBoards } from './board-model.ts';
import {
  DIAGNOSTIC_ID_PATTERN,
  FEATURE_ID_PATTERN,
  FIELD_NAME_PATTERN,
  LIMITS,
  PANEL_ID_PATTERN,
  PROBLEM_CODE_PATTERN,
  PROBLEM_TYPE_PATTERN,
  REASON_CODE_PATTERN,
  TRACE_ID_PATTERN,
} from './protocol.ts';
import type {
  BlockReason,
  CurrentRecord,
  FieldError,
  JsonObject,
  SlotResponseEnvelope,
  UiTree,
  ValidPanel,
} from './protocol.ts';
import { STEP_CHECKS } from './validate-actions.ts';
import { panelBoards } from './validate-board.ts';
import {
  Invalid,
  array,
  bounded,
  isJsonObject,
  isPlainObject,
  keys,
  messageString,
  object,
  patterned,
  run,
} from './validate-primitives.ts';
import type { PlainObject, ValidationResult } from './validate-primitives.ts';
import { featureRecord, queryResult, safeInteger } from './validate-records.ts';
import { problemSteps, stepOutcomes } from './validate-steps.ts';
import type { StepOutcome } from './validate-steps.ts';
import { aggregateResult } from './validate-summary.ts';
import { isQuerySource, isRecordSource, tree } from './validate-tree.ts';

export { isJsonObject, isMessage, isPlainObject } from './validate-primitives.ts';
export type { ValidationCode, ValidationFailure, ValidationResult } from './validate-primitives.ts';
export { locatorKey } from './validate-actions.ts';
export { isQuerySource, isRecordSource } from './validate-tree.ts';

/**
 * Validates a `ui-tree` as it is embedded in a slot response and returns a normalized copy. The
 * standalone document's pre-parse limits (16 KiB raw, JSON depth 32) concern bytes the browser
 * never receives; the embedded-tree rules (16 KiB canonical, node and condition depth) apply.
 */
export function validateTree(value: unknown): ValidationResult<UiTree> {
  return run(() => tree(value, ''));
}

/**
 * Panel data by data key: exactly the tree's keys; a resource key holds a plain JSON object, a
 * record key a valid `feature-record` or `null` (no such record), a query key `{ items,
 * truncated }`, an aggregate query key `{ measures, truncated }`.
 */
function panelData(
  value: unknown,
  declared: UiTree['data'],
  path: string,
): Readonly<Record<string, JsonObject | null>> {
  const data = object(value, `${path}/data`, 'data');
  const expected = Object.keys(declared);
  if (
    Object.keys(data).length !== expected.length ||
    !expected.every((key) => Object.hasOwn(data, key))
  ) {
    throw new Invalid('data_mismatch', `${path}/data`, "data keys must equal the tree's data keys");
  }
  const out: Record<string, JsonObject | null> = {};
  for (const key of expected) {
    const output = data[key];
    const at = `${path}/data/${key}`;
    if (isRecordSource(declared[key])) {
      out[key] = output === null ? null : featureRecord(output, at);
      continue;
    }
    const source = declared[key];
    if (isQuerySource(source)) {
      const measures = source.query.aggregate;
      out[key] =
        measures === undefined ? queryResult(output, at) : aggregateResult(output, measures, at);
      continue;
    }
    if (!isJsonObject(output)) {
      throw new Invalid('bad_type', at, 'resource output must be a JSON object');
    }
    out[key] = output;
  }
  return out;
}

/** A slot-response panel (closed: no `forms`, `collections` or other members; `boards` optional). */
function panel(value: unknown, path: string): ValidPanel {
  const raw = object(value, path, 'panel');
  keys(raw, path, ['feature', 'panelId', 'diagnosticId', 'tree', 'data'], ['boards', 'now']);
  const feature = patterned(
    raw['feature'],
    `${path}/feature`,
    FEATURE_ID_PATTERN,
    LIMITS.maxIdLength,
  );
  const panelId = patterned(
    raw['panelId'],
    `${path}/panelId`,
    PANEL_ID_PATTERN,
    LIMITS.maxIdLength,
  );
  const diagnosticId = patterned(
    raw['diagnosticId'],
    `${path}/diagnosticId`,
    DIAGNOSTIC_ID_PATTERN,
    32,
  );
  const validTree = tree(raw['tree'], `${path}/tree`);
  const data = panelData(raw['data'], validTree.data, path);
  const panelInfo = { feature, panelId, diagnosticId, tree: validTree, data };
  const dated =
    raw['now'] === undefined ? panelInfo : { ...panelInfo, now: panelNow(raw['now'], path) };
  if (raw['boards'] === undefined) return dated;
  const movable = new Set(
    collectBoards(validTree.root)
      .filter((board) => board.moves !== undefined)
      .map((board) => board.id),
  );
  return { ...dated, boards: panelBoards(raw['boards'], `${path}/boards`, movable) };
}

const TIME_ZONE_PATTERN = /^[A-Za-z][A-Za-z0-9_+/-]*$/;

/** A panel's `now` (ADR-0037): a real calendar day and an IANA time-zone name. */
function panelNow(value: unknown, path: string): RequestDay {
  const at = `${path}/now`;
  const raw = object(value, at, 'now');
  keys(raw, at, ['today', 'timeZone'], []);
  const today = raw['today'];
  if (typeof today !== 'string' || !isCalendarDate(today)) {
    throw new Invalid('bad_type', `${at}/today`, 'must be a calendar day YYYY-MM-DD');
  }
  const timeZone = patterned(raw['timeZone'], `${at}/timeZone`, TIME_ZONE_PATTERN, 64);
  return { today, timeZone };
}

/** Validates one panel of a slot response, including its tree and its data. */
export function validatePanel(value: unknown): ValidationResult<ValidPanel> {
  return run(() => panel(value, ''));
}

/**
 * Validates the envelope of the same-origin route's response: at most 16 panels, no two with the
 * same (feature, panelId). Each panel is then validated on its own with {@link validatePanel},
 * so one bad panel cannot hide the others.
 */
export function validateSlotResponse(value: unknown): ValidationResult<SlotResponseEnvelope> {
  return run(() => {
    const raw = object(value, '', 'slot response');
    keys(raw, '', ['panels'], []);
    const panels = array(raw['panels'], '/panels', 'panels');
    if (panels.length > LIMITS.maxPanels) {
      throw new Invalid('too_many_panels', '/panels', `at most ${LIMITS.maxPanels} panels`);
    }
    const seen = new Set<string>();
    for (const [index, entry] of panels.entries()) {
      if (!isPlainObject(entry)) continue;
      const id = JSON.stringify([entry['feature'], entry['panelId']]);
      if (seen.has(id)) {
        throw new Invalid('duplicate_panel', `/panels/${index}`, 'duplicate (feature, panelId)');
      }
      seen.add(id);
    }
    return { panels };
  });
}

/** A `panel` member of a submit answer: a valid slot-response panel or `null` (gone). */
function optionalPanel(value: unknown, path: string): ValidPanel | null {
  return value === null ? null : panel(value, path);
}

/** A valid `submit-response`: the refreshed panel, or `null` when it no longer renders. */
export interface ValidSubmitResponse {
  readonly panel: ValidPanel | null;
  /** A form's action sequence: every step, all succeeded (ADR-0018). */
  readonly steps?: readonly StepOutcome[];
}

/** Validates the `200` answer of the submit route (`submit-response`). */
export function validateSubmitResponse(value: unknown): ValidationResult<ValidSubmitResponse> {
  return run(() => {
    const raw = object(value, '', 'submit response');
    keys(raw, '', ['panel'], ['steps']);
    const refreshed = optionalPanel(raw['panel'], '/panel');
    if (raw['steps'] === undefined) return { panel: refreshed };
    const steps = stepOutcomes(STEP_CHECKS, raw['steps'], '/steps');
    if (steps.some((step) => step.state !== 'succeeded')) {
      throw new Invalid('bad_scope', '/steps', 'a submit-response lists only succeeded steps');
    }
    return { panel: refreshed, steps };
  });
}

/** A valid `submit-problem`, with its panel validated as a slot-response panel. */
export interface ValidSubmitProblem {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail: string;
  readonly code: string;
  readonly traceId: string;
  readonly diagnosticId?: string;
  /** The refreshed panel: absent when the server could not build one, `null` when it is gone. */
  readonly panel?: ValidPanel | null;
  /** With `version_conflict` only: the stored record's version and body, `null` if gone. */
  readonly current?: CurrentRecord | null;
  /** With `invalid_values` only. */
  readonly errors?: readonly FieldError[];
  /** With `action_blocked` only. */
  readonly reasons?: readonly BlockReason[];
  /** With `sequence_incomplete` only (ADR-0018): what is known about the sequence. */
  readonly outcome?: 'partial' | 'unresolved';
  readonly steps?: readonly StepOutcome[];
}

function currentRecord(value: unknown, path: string): CurrentRecord | null {
  if (value === null) return null;
  const raw = object(value, path, 'current');
  keys(raw, path, ['version', 'value'], []);
  const version = safeInteger(raw['version'], `${path}/version`, 1);
  const body = raw['value'];
  if (!isJsonObject(body)) throw new Invalid('bad_type', `${path}/value`, 'must be a JSON object');
  return { version, value: body };
}

/** A non-empty array of at most `max` entries, each checked by `item`. */
function nonEmpty<T>(
  value: unknown,
  path: string,
  what: string,
  max: number,
  item: (entry: PlainObject, at: string) => T,
): T[] {
  const list = bounded(value, path, what, max);
  if (list.length === 0) throw new Invalid('too_many_items', path, `at least one ${what}`);
  return list.map((entry, index) =>
    item(object(entry, `${path}/${index}`, what), `${path}/${index}`),
  );
}

/**
 * Validates a non-`200` answer of the submit route (`submit-problem`, RFC 9457): the closed
 * member set, every pattern and bound, and the semantic rules (`current` exactly with
 * `version_conflict` and status 409, `errors` only with `invalid_values` and 422, `reasons` only
 * with `action_blocked`, a `panel` that passes the slot-response panel checks).
 */
export function validateSubmitProblem(value: unknown): ValidationResult<ValidSubmitProblem> {
  return run(() => {
    const raw = object(value, '', 'problem');
    keys(
      raw,
      '',
      ['type', 'title', 'status', 'detail', 'code', 'traceId'],
      ['diagnosticId', 'panel', 'current', 'errors', 'reasons', 'outcome', 'steps'],
    );
    const type = patterned(raw['type'], '/type', PROBLEM_TYPE_PATTERN, LIMITS.maxProblemTypeLength);
    const title = messageString(raw['title'], '/title');
    const status = raw['status'];
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) {
      throw new Invalid('bad_number', '/status', 'status is an error status');
    }
    const detail = messageString(raw['detail'], '/detail');
    const code = patterned(raw['code'], '/code', PROBLEM_CODE_PATTERN, 64);
    const traceId = patterned(raw['traceId'], '/traceId', TRACE_ID_PATTERN, 32);
    const problem: {
      -readonly [K in keyof ValidSubmitProblem]: ValidSubmitProblem[K];
    } = { type, title, status, detail, code, traceId };
    if (raw['diagnosticId'] !== undefined) {
      problem.diagnosticId = patterned(
        raw['diagnosticId'],
        '/diagnosticId',
        DIAGNOSTIC_ID_PATTERN,
        32,
      );
    }
    if (Object.hasOwn(raw, 'panel')) problem.panel = optionalPanel(raw['panel'], '/panel');
    const sequence = problemSteps(STEP_CHECKS, raw, code);
    if (sequence) Object.assign(problem, sequence);
    const conflict = code === 'version_conflict';
    if (conflict !== Object.hasOwn(raw, 'current')) {
      throw new Invalid(
        'bad_scope',
        '/current',
        'current is present exactly with version_conflict',
      );
    }
    if (conflict) {
      if (status !== 409) throw new Invalid('bad_number', '/status', 'version_conflict is a 409');
      problem.current = currentRecord(raw['current'], '/current');
    }
    if (Object.hasOwn(raw, 'errors')) {
      if (code !== 'invalid_values' || status !== 422) {
        throw new Invalid('bad_scope', '/errors', 'errors only with invalid_values (422)');
      }
      problem.errors = nonEmpty(
        raw['errors'],
        '/errors',
        'errors',
        LIMITS.maxFieldErrors,
        (entry, at) => {
          keys(entry, at, ['field', 'message'], []);
          return {
            field: patterned(
              entry['field'],
              `${at}/field`,
              FIELD_NAME_PATTERN,
              LIMITS.maxNameLength,
            ),
            message: messageString(entry['message'], `${at}/message`),
          };
        },
      );
    }
    if (Object.hasOwn(raw, 'reasons')) {
      if (code !== 'action_blocked') {
        throw new Invalid('bad_scope', '/reasons', 'reasons only with action_blocked');
      }
      problem.reasons = nonEmpty(
        raw['reasons'],
        '/reasons',
        'reasons',
        LIMITS.maxBlockReasons,
        (entry, at) => {
          keys(entry, at, ['feature', 'code', 'message'], []);
          return {
            feature: patterned(
              entry['feature'],
              `${at}/feature`,
              FEATURE_ID_PATTERN,
              LIMITS.maxIdLength,
            ),
            code: patterned(entry['code'], `${at}/code`, REASON_CODE_PATTERN, 64),
            message: messageString(entry['message'], `${at}/message`),
          };
        },
      );
    }
    return problem;
  });
}

/** The panel's `diagnosticId` if present and well-formed, even when the rest is invalid. */
export function diagnosticIdOf(value: unknown): string | undefined {
  if (!isPlainObject(value)) return undefined;
  const id = value['diagnosticId'];
  return typeof id === 'string' && DIAGNOSTIC_ID_PATTERN.test(id) ? id : undefined;
}
