// The operation batches (ADR-0029, `opsVersion` 1) edit mode sends for each gesture. They name
// stable ids from the draft's outline; the host's engine checks and applies them to the latest
// saved draft (and says no in plain words when one doesn't apply). Pure.

import { choiceValue, schemaFor } from './edit-kinds.ts';
import type { NewField } from './edit-kinds.ts';
import type {
  DraftOutline,
  OutlineField,
  OutlinePage,
  OutlineSummaryItem,
  OutlineView,
} from './types.ts';

export type Batch = Readonly<Record<string, unknown>>;

const batch = (...ops: readonly Readonly<Record<string, unknown>>[]): Batch => ({
  opsVersion: 1,
  ops,
});

export function renamePage(page: OutlinePage, title: string): Batch {
  return batch({ op: 'setPageTitle', page: page.id, title });
}

/** A record field is renamed wherever it shows; any other entry only in this view. */
export function renameField(
  page: OutlinePage,
  view: OutlineView,
  field: OutlineField,
  label: string,
): Batch {
  if (field.field !== null && view.collection !== null) {
    return batch({ op: 'setFieldLabel', collection: view.collection, field: field.field, label });
  }
  return setFields(
    page,
    view,
    view.fields.map((shown) => (shown.key === field.key ? { ...shown.entry, label } : shown.entry)),
  );
}

function setFields(
  page: OutlinePage,
  view: OutlineView,
  entries: readonly Readonly<Record<string, unknown>>[],
): Batch {
  return batch({ op: 'setViewFields', page: page.id, view: view.id, fields: entries });
}

/** The view's fields in `order` (keys). */
export function reorder(page: OutlinePage, view: OutlineView, order: readonly string[]): Batch {
  const byKey = new Map(view.fields.map((field) => [field.key, field.entry]));
  return setFields(
    page,
    view,
    order.flatMap((key) => {
      const entry = byKey.get(key);
      return entry ? [entry] : [];
    }),
  );
}

/** `fields` with the one at `from` moved to `to`. */
export function moved<T>(fields: readonly T[], from: number, to: number): T[] {
  const next = [...fields];
  const [item] = next.splice(from, 1);
  if (item !== undefined) next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
  return next;
}

export function hide(page: OutlinePage, view: OutlineView, field: OutlineField): Batch {
  return setFields(
    page,
    view,
    view.fields.filter((shown) => shown.key !== field.key).map((shown) => shown.entry),
  );
}

export function show(page: OutlinePage, view: OutlineView, field: OutlineField): Batch {
  return setFields(page, view, [...view.fields.map((shown) => shown.entry), field.entry]);
}

/** A record field name (lowerCamelCase, 1 to 32 characters) for `label`, unused in `view`. */
export function fieldName(label: string, view: OutlineView): string {
  const words = label
    .normalize('NFKD')
    .replaceAll(/[^A-Za-z0-9 ]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '');
  const joined = words
    .map((word, index) =>
      index === 0 ? word.toLowerCase() : word[0]?.toUpperCase() + word.slice(1).toLowerCase(),
    )
    .join('');
  const base = (/^[a-z]/.test(joined) ? joined : `field${joined}`).slice(0, 28);
  const taken = new Set(
    [...view.fields, ...view.hidden].flatMap((field) => (field.field ? [field.field] : [])),
  );
  let name = base;
  for (let n = 2; taken.has(name); n += 1) name = `${base}${n}`;
  return name;
}

/**
 * "+ Field" (field kinds: `edit-kinds.ts`). A choice field keeps the choices as they were
 * written, as the labels its form or list shows.
 */
export function addField(
  page: OutlinePage,
  view: OutlineView,
  input: NewField,
  outline: Pick<DraftOutline, 'fieldTypes'> = {},
): Batch | null {
  const schema = schemaFor(input, outline);
  if (!view.collection || !schema) return null;
  const field = fieldName(input.label, view);
  const label = input.label.trim();
  const add = {
    op: 'addField',
    collection: view.collection,
    field,
    label,
    schema,
    ...(input.required && view.requiredAllowed ? { required: true } : {}),
  };
  const form = view.kind === 'edit' || view.kind === 'create';
  if (input.type === 'choice') {
    const options = Object.fromEntries(
      (input.choices ?? []).map((choice) => [choiceValue(choice), choice]),
    );
    const entry = form ? { field, label, options } : { label, value: { field }, options };
    return batch(add, {
      op: 'setViewFields',
      page: page.id,
      view: view.id,
      fields: [...view.fields.map((shown) => shown.entry), entry],
    });
  }
  return batch({ ...add, showIn: [{ page: page.id, view: view.id }] });
}

/**
 * A new choice for a choice field (ADR-0035: additive, even once published), last, reading as
 * written; `null` when it is empty or already one of the field's choices.
 */
export function addChoice(view: OutlineView, field: OutlineField, label: string): Batch | null {
  const value = choiceValue(label);
  if (!view.collection || field.field === null || value === '') return null;
  if (field.choices?.some((choice) => choice.value === value)) return null;
  return batch({
    op: 'addEnumValue',
    collection: view.collection,
    field: field.field,
    value,
    label: label.trim(),
  });
}

/** A list's order: by `sort`, or by when records were added (`null`); its filter stays. */
export function sortList(
  page: OutlinePage,
  view: OutlineView,
  sort: { readonly field: string; readonly direction: 'asc' | 'desc' } | null,
): Batch {
  return batch({
    op: 'setViewFilter',
    page: page.id,
    view: view.id,
    where: view.order?.where ?? null,
    sort,
  });
}

/** Who can see a page: `null` for everyone who can open it, or these roles. */
export function audience(page: OutlinePage, roles: readonly string[] | null): Batch {
  return batch({ op: 'setAudience', page: page.id, roles });
}

/** Which items of a summary: its tiles or its groups (breakdowns). */
export type SummaryPart = 'tiles' | 'groups';

function setSummary(
  page: OutlinePage,
  view: OutlineView,
  part: SummaryPart,
  items: readonly OutlineSummaryItem[],
): Batch {
  return part === 'tiles'
    ? batch({ op: 'setSummaryTiles', page: page.id, view: view.id, tiles: items })
    : batch({ op: 'setSummaryGroups', page: page.id, view: view.id, groups: items });
}

/** Renames one tile or group of a summary (the rest stays as it is). */
export function renameSummaryItem(
  page: OutlinePage,
  view: OutlineView,
  part: SummaryPart,
  id: string,
  label: string,
): Batch {
  const renamed = (item: OutlineSummaryItem): OutlineSummaryItem => ({ ...item, label });
  const items = view.summary?.[part] ?? [];
  return setSummary(
    page,
    view,
    part,
    items.map((item) => (item.id === id ? renamed(item) : item)),
  );
}

/** A summary's tiles or groups in `order` (ids). */
export function reorderSummary(
  page: OutlinePage,
  view: OutlineView,
  part: SummaryPart,
  order: readonly string[],
): Batch {
  const byId = new Map((view.summary?.[part] ?? []).map((item) => [item.id, item]));
  return setSummary(
    page,
    view,
    part,
    order.flatMap((id) => {
      const item = byId.get(id);
      return item ? [item] : [];
    }),
  );
}

/**
 * A board's columns from another choice field (ADR-0037). Its labels and moves name the old
 * field's choices, so they go too: the board is read only until moves are asked for again.
 */
export function boardGroup(page: OutlinePage, view: OutlineView, field: string): Batch {
  return view.board?.moves.length
    ? batch({
        op: 'setBoard',
        page: page.id,
        view: view.id,
        groupBy: field,
        options: null,
        moves: null,
      })
    : batch({ op: 'setBoard', page: page.id, view: view.id, groupBy: field, options: null });
}

/** How many cards a board's column shows before "Show more" (`null`: the default, 6). */
export function boardColumnLimit(
  page: OutlinePage,
  view: OutlineView,
  limit: number | null,
): Batch {
  return batch({ op: 'setBoard', page: page.id, view: view.id, columnLimit: limit });
}

/** Renames one column of a board (the others keep their labels). */
export function renameBoardColumn(
  page: OutlinePage,
  view: OutlineView,
  value: string,
  label: string,
): Batch {
  return batch({
    op: 'setBoard',
    page: page.id,
    view: view.id,
    options: { ...view.board?.options, [value]: label.trim() },
  });
}

/** Takes a board's moves away: cards stay where they are. */
export function boardReadOnly(page: OutlinePage, view: OutlineView): Batch {
  return batch({ op: 'setBoard', page: page.id, view: view.id, moves: null });
}
