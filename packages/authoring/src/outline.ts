/**
 * The outline of a draft for Studio's edit mode (experience plan §8.5): its pages, their views and
 * the fields each view shows or could show, with exactly what an edit gesture needs to build its
 * operation batch (stable ids, labels, the view's entries as they are), and the declared roles a
 * page's audience may name. It carries no records and nothing the administrator does not already
 * see in the preview. Pure.
 */

import type {
  CollectionView,
  CapabilityCatalog,
  FeaturePlan,
  PlanSummaryGroup,
  PlanSummaryTile,
  PlanView,
} from '@eachform/protocol';

import { referableEntities } from './field-kind-docs.ts';
import {
  collectionOf,
  entriesOf,
  entryKey,
  isBoardView,
  isCollectionView,
  isInputField,
  isSummaryView,
  recordFieldOf,
  viewIdOf,
  viewsOf,
} from './ops/access.ts';
import { choiceLabel, choiceOptions, fieldLabel, sortWords, words } from './ops/describe.ts';
import type { ViewField } from './ops/types.ts';
import { boardOutline } from './outline-board.ts';
import type { OutlineBoard } from './outline-board.ts';
import { conditionFields, entryRules } from './outline-expressions.ts';
import type { ConditionField, OutlineFieldRules } from './outline-expressions.ts';
import { regionsOutline } from './outline-regions.ts';
import type { OutlineRegion } from './outline-regions.ts';

export type {
  Comparator,
  ConditionField,
  OutlineComputed,
  OutlineFieldRules,
  OutlineRule,
} from './outline-expressions.ts';
export type { OutlineRegion, OutlineRegionPanel } from './outline-regions.ts';

export interface OutlineField extends OutlineFieldRules {
  /** Stable within its view (`field:serial`, `input:note`, `computed:Total`). */
  readonly key: string;
  readonly label: string;
  /**
   * `display` (a shown value), `control` (a form input), `input` (an action input) or `computed`
   * (a value computed from the record's fields, ADR-0037; removed by label).
   */
  readonly kind: 'display' | 'control' | 'input' | 'computed';
  /** The record field, for a collection view's entry. */
  readonly field: string | null;
  /** The entry as it is in the plan (sent back whole in `setViewFields`). */
  readonly entry: ViewField;
  /** A choice field's choices in declared order, with how they read (ADR-0035: more may be added). */
  readonly choices?: readonly { readonly value: string; readonly label: string }[];
}

export interface OutlineView {
  readonly id: string;
  readonly kind: PlanView['kind'];
  readonly title: string | null;
  /** The collection a collection view shows (else `null`: host data). */
  readonly collection: string | null;
  readonly fields: readonly OutlineField[];
  /** Record fields of the collection this view does not show (list, detail, edit, create). */
  readonly hidden: readonly OutlineField[];
  /** Whether "+ Field" adds to this view (a collection list, detail, edit or create view, a board). */
  readonly canAddField: boolean;
  /** Whether a new field may be required (its collection was never published). */
  readonly requiredAllowed: boolean;
  /**
   * The fields a condition or computed value of this view may read (ADR-0037): in a form its
   * controls in order (a `visibleWhen` reads only those above its entry), else the record's fields.
   * Empty for host data, summaries and actions.
   */
  readonly conditionFields: readonly ConditionField[];
  /**
   * A list of records: its filter (sent back whole when its order changes), its order (`null`:
   * by creation time) and the fields it may be sorted by, with each direction in words.
   */
  readonly order?: ListOrder | null;
  /**
   * A summary view's tiles and groups as they are in the plan (sent back whole, renamed or
   * reordered, in `setSummaryTiles` / `setSummaryGroups`). Absent for other kinds.
   */
  readonly summary?: {
    readonly tiles: readonly PlanSummaryTile[];
    readonly groups: readonly PlanSummaryGroup[];
  };
  /** A board's grouping, columns, labels, moves and column limit (`setBoard`). Absent otherwise. */
  readonly board?: OutlineBoard;
}

export interface ListOrder {
  readonly where: Readonly<Record<string, unknown>> | null;
  readonly sort: { readonly field: string; readonly direction: 'asc' | 'desc' } | null;
  readonly fields: readonly {
    readonly field: string;
    readonly label: string;
    /** "earliest first", "A to Z", "lowest first" … */
    readonly asc: string;
    readonly desc: string;
  }[];
}

export interface OutlinePage {
  readonly id: string;
  readonly title: string;
  readonly audience: readonly string[] | null;
  readonly navigation: string | null;
  readonly views: readonly OutlineView[];
}

export interface DraftOutline {
  readonly pages: readonly OutlinePage[];
  /**
   * Declared roles a page's audience may name: value (the role), a short name for it, and what it
   * means (the catalog's description).
   */
  readonly roles: readonly {
    readonly value: string;
    readonly label: string;
    readonly description: string;
  }[];
  /** The field types and kinds the host supports (its catalog's `storage.fieldTypes`). */
  readonly fieldTypes: readonly string[];
  /** Entities a reference field may name, with what to call them ("Person", "Job"). */
  readonly references: readonly { readonly entity: string; readonly label: string }[];
  /** What the host evaluates in pages (its catalog's `storage.expressions`, ADR-0037). */
  readonly expressions: readonly ('conditions' | 'computed')[];
  /** The regions the draft may rearrange (ADR-0031, `outline-regions.ts`). */
  readonly regions: readonly OutlineRegion[];
}

const FIELD_VIEW_KINDS: ReadonlySet<string> = new Set([
  'list',
  'detail',
  'edit',
  'create',
  'board',
]);
const isForm = (kind: string): boolean => kind === 'edit' || kind === 'create';

function kindOf(entry: ViewField, kind: PlanView['kind']): OutlineField['kind'] {
  if (isInputField(entry)) return 'input';
  if ('value' in entry && 'compute' in entry.value) return 'computed';
  return isForm(kind) || 'field' in entry ? 'control' : 'display';
}

function fieldOf(
  entry: ViewField,
  kind: PlanView['kind'],
  rules: OutlineFieldRules = {},
): OutlineField {
  return {
    key: entryKey(entry),
    label: entry.label,
    kind: kindOf(entry, kind),
    field: recordFieldOf(entry) ?? null,
    entry,
    ...rules,
  };
}

/** The entry a hidden record field gets when it is shown again in a view of `kind`. */
function shownEntry(
  field: string,
  label: string,
  kind: PlanView['kind'],
  options: Readonly<Record<string, string>> | undefined,
): ViewField {
  const labels = options === undefined ? {} : { options };
  return isForm(kind) ? { field, label, ...labels } : { label, value: { field }, ...labels };
}

function viewOutline(
  plan: FeaturePlan,
  page: NonNullable<FeaturePlan['pages'][string]>,
  view: PlanView,
  index: number,
  published: FeaturePlan | null,
): OutlineView {
  const collection =
    isCollectionView(view) || isSummaryView(view) || isBoardView(view) ? view.collection : null;
  const definition = collection === null ? undefined : collectionOf(plan, collection);
  const fields = entriesOf(view).map((entry) =>
    withChoices(
      plan,
      collection,
      definition,
      fieldOf(entry, view.kind, entryRules(plan, view, entry)),
    ),
  );
  const shown = new Set(fields.map((field) => field.field).filter((name) => name !== null));
  const hidden =
    definition && collection !== null && FIELD_VIEW_KINDS.has(view.kind)
      ? Object.keys(definition.record.properties)
          .filter((name) => !shown.has(name) && name !== definition.anchor.field)
          .map((name) => {
            const label = fieldLabel(plan, collection, name);
            const schema = definition.record.properties[name];
            // Shown again, a choice reads as it does elsewhere (or in words), not as stored.
            const options =
              schema?.type === 'string' && schema.enum !== undefined
                ? choiceOptions(plan, collection, name, schema.enum)
                : undefined;
            return withChoices(
              plan,
              collection,
              definition,
              fieldOf(shownEntry(name, label, view.kind, options), view.kind),
            );
          })
      : [];
  return {
    id: viewIdOf(page, view, index),
    kind: view.kind,
    title: view.title ?? null,
    collection,
    fields,
    hidden,
    canAddField: definition !== undefined && FIELD_VIEW_KINDS.has(view.kind),
    requiredAllowed: collection !== null && published?.collections?.[collection] === undefined,
    conditionFields: definition === undefined ? [] : conditionFields(plan, view, definition),
    ...(view.kind === 'list' && isCollectionView(view) && definition && collection !== null
      ? { order: listOrder(plan, view, collection, definition) }
      : {}),
    ...(isSummaryView(view)
      ? { summary: { tiles: view.tiles ?? [], groups: view.groups ?? [] } }
      : {}),
    ...(isBoardView(view) ? { board: boardOutline(plan, view) } : {}),
  };
}

/** `field` with its choices when it shows a choice field of `collection`. */
function withChoices(
  plan: FeaturePlan,
  collection: string | null,
  definition: ReturnType<typeof collectionOf>,
  field: OutlineField,
): OutlineField {
  if (collection === null || definition === undefined || field.field === null) return field;
  const schema = Object.hasOwn(definition.record.properties, field.field)
    ? definition.record.properties[field.field]
    : undefined;
  if (schema?.type !== 'string' || schema.enum === undefined) return field;
  const name = field.field;
  return {
    ...field,
    choices: schema.enum.map((value) => ({
      value,
      label: choiceLabel(plan, collection, name, value),
    })),
  };
}

const SORTABLE: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean']);

function listOrder(
  plan: FeaturePlan,
  view: CollectionView,
  collection: string,
  definition: NonNullable<ReturnType<typeof collectionOf>>,
): ListOrder {
  const fields = Object.entries(definition.record.properties).flatMap(([field, schema]) =>
    schema !== undefined && SORTABLE.has(schema.type) && field !== definition.anchor.field
      ? [
          {
            field,
            label: fieldLabel(plan, collection, field),
            asc: sortWords(schema, false),
            desc: sortWords(schema, true),
          },
        ]
      : [],
  );
  return {
    where: view.where === undefined ? null : { ...view.where },
    sort:
      view.sort === undefined
        ? null
        : { field: view.sort.field, direction: view.sort.direction ?? 'asc' },
    fields,
  };
}

/** What to call an entity a reference names: "Person" for the host's users. */
function entityLabel(entity: string): string {
  return entity === 'user' ? 'Person' : words(entity);
}

/** The roles a page of `catalog`'s page surfaces may be for (all declared roles if it says none). */
function roleChoices(catalog: CapabilityCatalog) {
  const declared = catalog.roles ?? {};
  const admitted = new Set<string>();
  for (const capability of Object.values(catalog.capabilities)) {
    if (capability?.kind === 'pageSurface' && capability.authorable) {
      for (const role of capability.roles ?? []) admitted.add(role);
    }
  }
  return Object.entries(declared)
    .filter(([name]) => admitted.size === 0 || admitted.has(name))
    .map(([name, role]) => {
      const description = role?.description ?? '';
      return { value: name, label: roleName(name, description), description };
    });
}

/**
 * A role's short name: the head of a "Name: what it may do" description, else the role's words
 * ("Supervisor: sees every job…" → "Supervisor"; `admin` → "Admin").
 */
function roleName(name: string, description: string): string {
  const colon = description.indexOf(':');
  const head = colon > 0 ? description.slice(0, colon).trim() : '';
  return head.length > 0 && head.length <= 40 ? head : words(name);
}

/** The edit-mode outline of `plan`. */
export function outlineOf(
  plan: FeaturePlan,
  catalog: CapabilityCatalog,
  published: FeaturePlan | null,
): DraftOutline {
  const pages = Object.entries(plan.pages).flatMap(([id, page]) =>
    page === undefined
      ? []
      : [
          {
            id,
            title: page.title,
            audience: page.audience?.roles ?? null,
            navigation: page.navigation?.label ?? null,
            views: viewsOf(page).map((view, index) =>
              viewOutline(plan, page, view, index, published),
            ),
          },
        ],
  );
  return {
    pages,
    roles: roleChoices(catalog),
    fieldTypes: catalog.storage?.fieldTypes ?? [],
    expressions: catalog.storage?.expressions ?? [],
    references: Object.keys(referableEntities(catalog)).map((entity) => ({
      entity,
      label: entityLabel(entity),
    })),
    regions: regionsOutline(plan, catalog),
  };
}
