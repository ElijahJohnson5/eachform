/**
 * Why one operation could not be applied, in words a model can act on: what is wrong and what is
 * allowed instead. Codes are stable: `ops.missing.<element>` (the addressed element does not
 * exist), `ops.exists.<element>` (an added element already exists), `ops.storage.<issue>` (a
 * storage change records saved under the published revision would not survive; the protocol's
 * compatibility issue code) and a few per-operation codes. `rebaseOps` turns `missing` and
 * `exists` into conflicts named in product language.
 */

import type { FeaturePlan, PlanPage } from '@eachform/protocol';

import { collectionOf, viewIdOf, viewsOf } from './access.ts';

export interface OpFailure {
  readonly code: string;
  readonly message: string;
  readonly alternative: string;
}

/** Elements an operation addresses by stable ID. */
export type Element =
  | 'page'
  | 'view'
  | 'collection'
  | 'field'
  | 'choice'
  | 'link'
  | 'step'
  | 'input'
  | 'region'
  | 'menu';

const tick = (value: string): string => `\`${value}\``;

/** `a`, `a or b`, `a, b or c` (code-formatted), or `none`. */
export function choices(values: readonly string[]): string {
  if (values.length === 0) return 'none';
  const ticked = values.map(tick);
  return ticked.length === 1
    ? (ticked[0] ?? '')
    : `${ticked.slice(0, -1).join(', ')} or ${ticked.at(-1) ?? ''}`;
}

export function failure(code: string, message: string, alternative: string): OpFailure {
  return { code, message, alternative };
}

export function missingPage(plan: FeaturePlan, id: string): OpFailure {
  return failure(
    'ops.missing.page',
    `there is no page ${tick(id)}`,
    `Address one of the plan's pages: ${choices(Object.keys(plan.pages))}.`,
  );
}

export function missingView(pageId: string, page: PlanPage, id: string): OpFailure {
  const ids = viewsOf(page).map((view, index) => viewIdOf(page, view, index));
  return failure(
    'ops.missing.view',
    `page ${tick(pageId)} has no view ${tick(id)}`,
    `Address one of its views: ${choices(ids)}.`,
  );
}

export function missingCollection(plan: FeaturePlan, name: string): OpFailure {
  return failure(
    'ops.missing.collection',
    `there is no collection ${tick(name)}`,
    `Address one of the plan's collections: ${choices(Object.keys(plan.collections ?? {}))}, or add it first with addCollection.`,
  );
}

export function missingField(plan: FeaturePlan, collection: string, field: string): OpFailure {
  const fields = Object.keys(collectionOf(plan, collection)?.record.properties ?? {});
  return failure(
    'ops.missing.field',
    `collection ${tick(collection)} has no field ${tick(field)}`,
    `Address one of its fields: ${choices(fields)}, or add it first with addField.`,
  );
}

export function missing(element: Element, message: string, alternative: string): OpFailure {
  return failure(`ops.missing.${element}`, message, alternative);
}

export function exists(element: Element, message: string, alternative: string): OpFailure {
  return failure(`ops.exists.${element}`, message, alternative);
}

/** The element a `missing`/`exists` failure code is about, if it is one. */
export function elementOf(
  code: string,
): { kind: 'missing' | 'exists'; element: Element } | undefined {
  const match =
    /^ops\.(missing|exists)\.(page|view|collection|field|choice|link|step|input|menu)$/.exec(code);
  if (!match) return undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the pattern admits exactly these words
  return { kind: match[1] as 'missing' | 'exists', element: match[2] as Element };
}
