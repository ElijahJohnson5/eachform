import type {
  BoardView,
  CollectionView,
  FeaturePlan,
  PlanBinding,
  PlanComputedValue,
  PlanView,
  RecordOperation,
  ResourceView,
  SummaryView,
} from '@eachform/protocol';

/** A schema-valid plan binding by kind (the schema allows exactly one member). */
export type BindingKind =
  | { readonly kind: 'const'; readonly value: unknown }
  | { readonly kind: 'context'; readonly path: string }
  | { readonly kind: 'field'; readonly path: string }
  | { readonly kind: 'record'; readonly name: 'id' | 'createdAt' | 'updatedAt' };

/** Which kind of binding a schema-valid {@link PlanBinding} is. */
export function bindingKind(binding: PlanBinding): BindingKind {
  if (Object.hasOwn(binding, 'const')) return { kind: 'const', value: binding.const };
  if (binding.context !== undefined) return { kind: 'context', path: binding.context };
  if (binding.record !== undefined) return { kind: 'record', name: binding.record };
  return { kind: 'field', path: binding.field ?? '' };
}

/** Whether a shown value is computed (ADR-0037) rather than bound. */
export function isComputedValue(
  value: PlanBinding | PlanComputedValue,
): value is PlanComputedValue {
  return Object.hasOwn(value, 'compute');
}

/** Whether a view reads a host resource (`source`) rather than one of the plan's collections. */
export function isResourceView(view: PlanView): view is ResourceView {
  return Object.hasOwn(view, 'source');
}

/** Whether a view lists, shows or edits records of one of the plan's collections. */
export function isCollectionView(view: PlanView): view is CollectionView {
  return Object.hasOwn(view, 'collection') && view.kind !== 'summary' && view.kind !== 'board';
}

/** Whether a view shows records in columns by a choice field (ADR-0038). */
export function isBoardView(view: PlanView): view is BoardView {
  return view.kind === 'board';
}

/** Whether a view shows numbers over one of the plan's collections (ADR-0036). */
export function isSummaryView(view: PlanView): view is SummaryView {
  return view.kind === 'summary';
}

/** One view of a page with its data key (also its form id) and JSON Pointer. */
export interface PageView {
  readonly view: PlanView;
  /** `view` for a page's single `view`, else the view's `id`. */
  readonly key: string;
  /** JSON Pointer of the view in the plan. */
  readonly pointer: string;
  /** The view's index in `views` (undefined for a single `view`). */
  readonly index: number | undefined;
}

type PlanPage = NonNullable<FeaturePlan['pages'][string]>;

/** A page's views in order: its single `view`, or each of `views`. */
export function pageViews(page: PlanPage, pagePointer: string): PageView[] {
  if (page.view !== undefined) {
    return [{ view: page.view, key: 'view', pointer: `${pagePointer}/view`, index: undefined }];
  }
  return (page.views ?? []).map((view, index) => ({
    view,
    key: view.id ?? `view${index}`,
    pointer: `${pagePointer}/views/${index}`,
    index,
  }));
}

/** The record operations each collection view kind needs. */
const VIEW_OPERATIONS: Readonly<
  Record<
    CollectionView['kind'] | SummaryView['kind'] | BoardView['kind'],
    readonly RecordOperation[]
  >
> = {
  list: ['list'],
  // A board shows what a list of the same records shows; its moves also need `transition`
  // (checked by `check-board-views.ts`).
  board: ['list'],
  // A summary counts exactly what a list of the same records shows (ADR-0036).
  summary: ['list'],
  detail: ['read'],
  edit: ['read', 'update'],
  create: ['create'],
  // `transition` only with a transition step (checked by `action-view.ts`).
  action: ['read'],
};

/** The record operations a collection view needs. */
export function viewOperations(
  kind: CollectionView['kind'] | SummaryView['kind'] | BoardView['kind'],
): readonly RecordOperation[] {
  return VIEW_OPERATIONS[kind];
}
