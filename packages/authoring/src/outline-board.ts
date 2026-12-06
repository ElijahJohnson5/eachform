/**
 * A board's part of the edit-mode outline (ADR-0038): what Studio's board panel needs to build a
 * `setBoard` batch. The field it groups by and the choice fields it could group by instead, its
 * columns in order as they read, its labels and moves as they are in the plan (sent back whole)
 * and its column limit.
 */

import type { BoardMove, BoardView, FeaturePlan } from '@eachform/protocol';

import { collectionOf } from './ops/access.ts';
import { choiceLabel, fieldLabel } from './ops/describe.ts';

export interface OutlineBoard {
  readonly groupBy: string;
  /** Choice fields (string `enum`, not the anchor) the board could group by, in record order. */
  readonly groupable: readonly { readonly field: string; readonly label: string }[];
  /** The columns in the field's declared order, as they read on the board. */
  readonly columns: readonly { readonly value: string; readonly label: string }[];
  readonly options: Readonly<Record<string, string | undefined>> | null;
  readonly moves: readonly BoardMove[];
  readonly columnLimit: number | null;
}

/** The outline of board `view`. */
export function boardOutline(plan: FeaturePlan, view: BoardView): OutlineBoard {
  const definition = collectionOf(plan, view.collection);
  const properties = definition?.record.properties ?? {};
  const groupable = Object.entries(properties).flatMap(([field, schema]) =>
    schema?.type === 'string' && schema.enum !== undefined && field !== definition?.anchor.field
      ? [{ field, label: fieldLabel(plan, view.collection, field) }]
      : [],
  );
  const grouped = Object.hasOwn(properties, view.groupBy) ? properties[view.groupBy] : undefined;
  const values = grouped?.type === 'string' ? (grouped.enum ?? []) : [];
  return {
    groupBy: view.groupBy,
    groupable,
    columns: values.map((value) => ({
      value,
      label: view.options?.[value] ?? choiceLabel(plan, view.collection, view.groupBy, value),
    })),
    options: view.options === undefined ? null : { ...view.options },
    moves: view.moves === undefined ? [] : structuredClone(view.moves),
    columnLimit: view.columnLimit ?? null,
  };
}
