/**
 * Eval assertions on where a form goes after it saved (ADR-0039): the form's `afterSave` stays
 * (`stay`), returns to a page (`page`), or is the default (`default`, none in the plan), and its
 * message names these fields. Structure only, never wording.
 */

import type { FeaturePlan } from '@eachform/protocol';

export interface AfterSaveAssertion {
  readonly kind: 'afterSave';
  readonly page: string;
  readonly view: string;
  readonly goes: 'stay' | 'default' | { readonly page: string };
  /** The message names each of these fields (`{field}`). */
  readonly messageFields?: readonly string[];
}

/** Why an after-save assertion does not hold on `after`, or `undefined` when it does. */
export function failedAfterSaveAssertion(
  assertion: AfterSaveAssertion,
  after: FeaturePlan,
): string | undefined {
  const page = after.pages[assertion.page];
  // Drafts are normalized (every view has an id); a single `view` is the page's only one.
  const view = page?.view ?? page?.views?.find((candidate) => candidate.id === assertion.view);
  if (view === undefined) return `no view ${assertion.view} on ${assertion.page}`;
  const value = 'afterSave' in view ? view.afterSave : undefined;
  const said = JSON.stringify(value ?? null);
  if (assertion.goes === 'stay') return value === false ? undefined : `does not stay: ${said}`;
  if (assertion.goes === 'default') {
    return value === undefined ? undefined : `is not the default: ${said}`;
  }
  if (value === undefined || value === false || value.page !== assertion.goes.page) {
    return `does not return to ${assertion.goes.page}: ${said}`;
  }
  const missing = (assertion.messageFields ?? []).filter(
    (field) => !(value.message ?? '').includes(`{${field}}`),
  );
  return missing.length === 0 ? undefined : `message does not name ${missing.join(', ')}: ${said}`;
}
