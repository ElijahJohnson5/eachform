/**
 * Browser side of page form action sequences (ADR-0018). The server identifies an execution by
 * the submit's idempotency key and refuses the same key with other values; so when an attempt
 * ends `sequence_incomplete`, the form keeps that attempt (key, values, expected version) and
 * the next submit sends exactly it again: the server resumes after the last step that
 * succeeded and never repeats one. Any other outcome forgets it.
 */

import type { SubmitOutcome } from './client.ts';
import type { FormNode, JsonObject, ValidPanel } from './protocol.ts';
import { isRecordSource } from './validate.ts';

/** An attempt to submit again. */
export interface PendingAttempt {
  readonly idempotencyKey: string;
  readonly values: JsonObject;
  readonly expectedVersion: number | null | undefined;
}

/**
 * `expectedVersion` for a form with steps: the version of the record its transition moves (the
 * record source the step names), `null` when that source bound no record; `undefined` without a
 * transition (the request then has no `expectedVersion`).
 */
export function transitionVersion(form: FormNode, panel: ValidPanel): number | null | undefined {
  for (const step of form.submit.steps ?? []) {
    if (!('transition' in step)) continue;
    const source = panel.tree.data[step.transition.record];
    if (source === undefined || !isRecordSource(source)) return null;
    const version = panel.data[step.transition.record]?.['version'];
    return typeof version === 'number' ? version : null;
  }
  return undefined;
}

/** The attempt to send again after `outcome`, or `undefined` to start a new one next time. */
export function pendingAfter(
  outcome: SubmitOutcome,
  values: JsonObject,
  expectedVersion: number | null | undefined,
): PendingAttempt | undefined {
  if (outcome.kind !== 'rejected' || outcome.problem.code !== 'sequence_incomplete') {
    return undefined;
  }
  return { idempotencyKey: outcome.idempotencyKey, values, expectedVersion };
}
