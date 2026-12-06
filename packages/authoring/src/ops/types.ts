/**
 * `PlanOp` v1 (ADR-0029): small typed edits of a `FeaturePlanV1` draft. A model tool loop and
 * direct edits in the preview both produce them, and both go through the same `applyOps`, the
 * same checker, the same changelog and the same undo.
 *
 * Operations address **stable IDs**, never labels or positions: a collection by its name, a field
 * by its record property name, a page by its page id, a view by its id within the page, a step by
 * its step id, a link by the page it opens and an enum value by the value itself. Labels and
 * titles are data an operation changes, so a rename never breaks a later operation and a batch
 * can be re-applied onto a newer draft (`rebaseOps`). A page's single `view` is addressed as view
 * `view` (its data key and form id in the lowered bundle); `normalizePlan` makes that explicit.
 *
 * Insertions take an optional `before` (the stable ID of the sibling they go in front of) and
 * otherwise append, so every removal has an exact inverse.
 */

import type {
  BoardMove,
  FeaturePlan,
  FieldSchema,
  MenuProfile,
  NavigationEntry,
  PlanAfterSave,
  PlanBinding,
  PlanCollection,
  PlanComputation,
  PlanLink,
  PlanPage,
  PlanRecordCondition,
  PlanRegion,
  PlanSort,
  PlanStep,
  PlanStepBinding,
  PlanSummaryGroup,
  PlanSummaryTile,
  PlanView,
  SummaryView,
} from '@eachform/protocol';

/** Version of the operation format. A batch names it; another version is refused. */
export const OPS_VERSION = 1 as const;

/** A page view by stable ID. */
export interface ViewRef {
  readonly page: string;
  readonly view: string;
}

/** One entry of a view's `fields`: a displayed value, a record form control or an action input. */
export type ViewField = Exclude<PlanView, SummaryView>['fields'][number];

/** Feature: the description and version (the feature id never changes). `null` removes. */
export interface SetFeatureInfoOp {
  readonly op: 'setFeatureInfo';
  readonly description?: string | null;
  readonly version?: string;
}

/**
 * Feature: the permissions the feature requests (they must cover what its pages and actions use;
 * reviewers and installers see them).
 */
export interface SetPermissionsOp {
  readonly op: 'setPermissions';
  readonly permissions: readonly string[];
}

/** Collections: a new feature-owned collection (`definition` as in the plan). */
export interface AddCollectionOp {
  readonly op: 'addCollection';
  readonly collection: string;
  readonly definition: PlanCollection;
}

/** Removes a collection the published revision does not have. */
export interface RemoveCollectionOp {
  readonly op: 'removeCollection';
  readonly collection: string;
}

/**
 * A new record field `field` with `schema` (feature-storage field subset), before field `before`
 * in the record or last. `label` is how views show it; `showIn` appends it to those views (a
 * displayed value in list and detail views, a form control in edit and create views). On a
 * published collection it must be optional.
 */
export interface AddFieldOp {
  readonly op: 'addField';
  readonly collection: string;
  readonly field: string;
  readonly label: string;
  readonly schema: FieldSchema;
  readonly required?: boolean;
  readonly showIn?: readonly ViewRef[];
  readonly before?: string;
}

/** Removes a field the published revision does not have, and every view entry showing it. */
export interface RemoveFieldOp {
  readonly op: 'removeField';
  readonly collection: string;
  readonly field: string;
}

/** Renames a field's label in every view that shows it, or only in view `in`. */
export interface SetFieldLabelOp {
  readonly op: 'setFieldLabel';
  readonly collection: string;
  readonly field: string;
  readonly label: string;
  readonly in?: ViewRef;
}

/**
 * Whether records must have the field. Only for a field the published revision does not have
 * (added in this draft): storage refuses both directions on a field records may already hold.
 */
export interface SetFieldRequiredOp {
  readonly op: 'setFieldRequired';
  readonly collection: string;
  readonly field: string;
  readonly required: boolean;
}

/**
 * A new choice of a string `enum` field, before choice `before` or last. `label` is added to
 * every form control of the field that labels its choices.
 */
export interface AddEnumValueOp {
  readonly op: 'addEnumValue';
  readonly collection: string;
  readonly field: string;
  readonly value: string;
  readonly label?: string;
  readonly before?: string;
}

/** Removes a choice (and its labels in views) from a field the published revision lacks. */
export interface RemoveEnumValueOp {
  readonly op: 'removeEnumValue';
  readonly collection: string;
  readonly field: string;
  readonly value: string;
}

/** The fields records are indexed by (what list views may filter on). */
export interface SetIndexesOp {
  readonly op: 'setIndexes';
  readonly collection: string;
  readonly indexes: readonly string[];
}

/** Pages: a new page (`definition` as in the plan; a single `view` becomes view `view`). */
export interface AddPageOp {
  readonly op: 'addPage';
  readonly page: string;
  readonly definition: PlanPage;
}

/** Removes a page and every link to it. */
export interface RemovePageOp {
  readonly op: 'removePage';
  readonly page: string;
}

export interface SetPageTitleOp {
  readonly op: 'setPageTitle';
  readonly page: string;
  readonly title: string;
}

/** The declared roles a page is meant for; `null`: no audience (whoever the host allows). */
export interface SetAudienceOp {
  readonly op: 'setAudience';
  readonly page: string;
  readonly roles: readonly string[] | null;
}

/** The page's navigation entry; `null` takes it out of the navigation. */
export interface SetNavigationOp {
  readonly op: 'setNavigation';
  readonly page: string;
  readonly navigation: NavigationEntry | null;
}

/** Views: a new view (with an `id`) on a page, before view `before` or last. */
export interface AddViewOp {
  readonly op: 'addView';
  readonly page: string;
  readonly view: PlanView;
  readonly before?: string;
}

/** Removes a view (a page keeps at least one). */
export interface RemoveViewOp {
  readonly op: 'removeView';
  readonly page: string;
  readonly view: string;
}

/** A view's fields, complete and in order: what it shows, how (label, badge) and what it hides. */
export interface SetViewFieldsOp {
  readonly op: 'setViewFields';
  readonly page: string;
  readonly view: string;
  readonly fields: readonly ViewField[];
}

/**
 * Which records a collection list shows: `where` (`null`: all) and, if given, `limit` and `sort`
 * (their order, ADR-0035; `null`: by creation time).
 */
export interface SetViewFilterOp {
  readonly op: 'setViewFilter';
  readonly page: string;
  readonly view: string;
  readonly where: Readonly<Record<string, PlanBinding | undefined>> | null;
  readonly limit?: number | null;
  readonly sort?: PlanSort | null;
}

/**
 * Where an edit or create form goes after it saved (ADR-0039): `false` stays on the form; an
 * object returns to `page` (default: the page the form was opened from) and says `message`
 * there (`{field}` is what the form sent for that field); `null` the default (back to the page
 * it was opened from, saying what it saved).
 */
export interface SetAfterSaveOp {
  readonly op: 'setAfterSave';
  readonly page: string;
  readonly view: string;
  readonly afterSave: PlanAfterSave | null;
}

/** A link to another page (at most one per target page in a view), before the link to `before`. */
export interface AddLinkOp {
  readonly op: 'addLink';
  readonly page: string;
  readonly view: string;
  readonly link: PlanLink;
  readonly before?: string;
}

/** Removes the view's link to page `to`. */
export interface RemoveLinkOp {
  readonly op: 'removeLink';
  readonly page: string;
  readonly view: string;
  readonly to: string;
}

/** Actions: a step of an `action` view, before step `before` or last. */
export interface AddActionStepOp {
  readonly op: 'addActionStep';
  readonly page: string;
  readonly view: string;
  readonly step: PlanStep;
  readonly before?: string;
}

/** Binds (or, with `null`, unbinds) one input of an action step. */
export interface BindStepInputOp {
  readonly op: 'bindStepInput';
  readonly page: string;
  readonly view: string;
  readonly step: string;
  readonly input: string;
  readonly binding: PlanStepBinding | null;
}

/** Removes a step (an action keeps at least one). */
export interface RemoveActionStepOp {
  readonly op: 'removeActionStep';
  readonly page: string;
  readonly view: string;
  readonly step: string;
}

/**
 * Summaries (ADR-0036): a summary view's tiles, complete and in order (what each counts or adds
 * up, its label, format and link). An empty list removes them. A new summary is `addView` with a
 * view of kind `summary`.
 */
export interface SetSummaryTilesOp {
  readonly op: 'setSummaryTiles';
  readonly page: string;
  readonly view: string;
  readonly tiles: readonly PlanSummaryTile[];
}

/** A summary view's breakdowns (groups), complete and in order. An empty list removes them. */
export interface SetSummaryGroupsOp {
  readonly op: 'setSummaryGroups';
  readonly page: string;
  readonly view: string;
  readonly groups: readonly PlanSummaryGroup[];
}

/**
 * Boards (ADR-0038): what a board view groups by and how its cards move. Each member given is
 * set; the others stay. `groupBy`: the choice field its columns are; `options`: how columns read
 * (`null`: as the plan's forms and lists label the field); `moves`: the moves a card may make, each
 * from one of `from` to `to` (`null` or empty: read only); `columnLimit`: cards per column before
 * "show more" (`null`: 6). A new board is `addView` with a view of kind `board`; its card fields
 * are `setViewFields` (the first is the card's title) and its filter and order `setViewFilter`.
 */
export interface SetBoardOp {
  readonly op: 'setBoard';
  readonly page: string;
  readonly view: string;
  readonly groupBy?: string;
  readonly options?: Readonly<Record<string, string | undefined>> | null;
  readonly moves?: readonly BoardMove[] | null;
  readonly columnLimit?: number | null;
}

/**
 * Conditional UI (ADR-0037): when a view entry shows (`visibleWhen`) or a form field is required
 * (`requiredWhen`), depending on other fields of the record; `null` removes the condition. The
 * entry is the one showing or asking for record field `field`, or (for a computed or fixed value)
 * the one labelled `label`: exactly one of the two.
 */
export interface SetFieldConditionOp {
  readonly op: 'setFieldCondition';
  readonly page: string;
  readonly view: string;
  readonly field?: string;
  readonly label?: string;
  readonly rule: 'visibleWhen' | 'requiredWhen';
  readonly condition: PlanRecordCondition | null;
}

/**
 * Computed values (ADR-0037): a value computed from the record's fields, shown with `label`
 * before the entry for record field (or labelled) `before`, or last.
 */
export interface AddComputedFieldOp {
  readonly op: 'addComputedField';
  readonly page: string;
  readonly view: string;
  readonly label: string;
  readonly compute: PlanComputation;
  readonly before?: string;
}

/** Removes the computed value labelled `label`. */
export interface RemoveComputedFieldOp {
  readonly op: 'removeComputedField';
  readonly page: string;
  readonly view: string;
  readonly label: string;
}

/** Escape hatch: the whole plan (the single-shot fallback adapter, repairs). */
/**
 * Regions (ADR-0031): the feature's whole layout of replaceable region `region` (its rows and
 * read-only views, as in the plan), or `null` to give the region the app's usual layout back.
 */
export interface ReplaceRegionOp {
  readonly op: 'replaceRegion';
  readonly region: string;
  readonly definition: PlanRegion | null;
}

/**
 * Menus (ADR-0041): the feature's whole profile of host menu `menu` (its links in order, named
 * groups, new names and hidden links, as in the plan), or `null` to give the menu the app's
 * usual order back.
 */
export interface ArrangeMenuOp {
  readonly op: 'arrangeMenu';
  readonly menu: string;
  readonly profile: MenuProfile | null;
}

export interface ReplacePlanOp {
  readonly op: 'replacePlan';
  readonly plan: FeaturePlan;
}

export type PlanOp =
  | SetFeatureInfoOp
  | SetPermissionsOp
  | AddCollectionOp
  | RemoveCollectionOp
  | AddFieldOp
  | RemoveFieldOp
  | SetFieldLabelOp
  | SetFieldRequiredOp
  | AddEnumValueOp
  | RemoveEnumValueOp
  | SetIndexesOp
  | AddPageOp
  | RemovePageOp
  | SetPageTitleOp
  | SetAudienceOp
  | SetNavigationOp
  | AddViewOp
  | RemoveViewOp
  | SetViewFieldsOp
  | SetViewFilterOp
  | SetAfterSaveOp
  | AddLinkOp
  | RemoveLinkOp
  | AddActionStepOp
  | BindStepInputOp
  | RemoveActionStepOp
  | SetSummaryTilesOp
  | SetSummaryGroupsOp
  | SetBoardOp
  | ReplaceRegionOp
  | ArrangeMenuOp
  | SetFieldConditionOp
  | AddComputedFieldOp
  | RemoveComputedFieldOp
  | ReplacePlanOp;

export type PlanOpKind = PlanOp['op'];

/** Every operation kind, in the order of the ADR-0029 table. */
export const PLAN_OP_KINDS: readonly PlanOpKind[] = [
  'setFeatureInfo',
  'setPermissions',
  'addCollection',
  'removeCollection',
  'addField',
  'removeField',
  'setFieldLabel',
  'setFieldRequired',
  'addEnumValue',
  'removeEnumValue',
  'setIndexes',
  'addPage',
  'removePage',
  'setPageTitle',
  'setAudience',
  'setNavigation',
  'addView',
  'removeView',
  'setViewFields',
  'setViewFilter',
  'setAfterSave',
  'addLink',
  'removeLink',
  'addActionStep',
  'bindStepInput',
  'removeActionStep',
  'setSummaryTiles',
  'setSummaryGroups',
  'setBoard',
  'replaceRegion',
  'arrangeMenu',
  'setFieldCondition',
  'addComputedField',
  'removeComputedField',
  'replacePlan',
];

/** A batch as a model or a client sends it. */
export interface PlanOpBatch {
  readonly opsVersion: typeof OPS_VERSION;
  readonly ops: readonly PlanOp[];
}

/** Most operations in one batch. */
export const MAX_BATCH_OPS = 40;

/**
 * One problem with a batch, phrased so a model can repair it: which operation (`op`, its index in
 * the batch; `null` when it is about the batch or cannot be attributed), what is wrong and what is
 * allowed instead. Checker diagnostics keep their `plan.*` code and carry a `pointer` into the
 * resulting plan; parse problems carry a `pointer` into the batch.
 */
export interface OpProblem {
  readonly op: number | null;
  readonly code: string;
  readonly severity: 'error' | 'warning';
  readonly message: string;
  readonly alternative: string;
  readonly pointer?: string;
}

/** One changelog line (product language, generated from the operation, never model text). */
export interface ChangeLine {
  /** Index of the operation in its batch. */
  readonly op: number;
  readonly text: string;
}

/** What a batch is checked against. */
export interface ApplyInputs {
  readonly catalog: unknown;
  readonly contract: unknown;
  /**
   * The plan of the revision the tenant has published (the draft's base when it is installed), or
   * `null` for a feature never published. Storage changes are allowed only in directions records
   * already saved under it survive.
   */
  readonly published: FeaturePlan | null;
}

/** Result of `applyOps`. */
export interface ApplyResult {
  /** No `error` problems: `plan` is the new draft. */
  readonly ok: boolean;
  /** The new draft when `ok`, else the (normalized) input plan unchanged. */
  readonly plan: FeaturePlan;
  /** Errors (when not `ok`) and warnings. */
  readonly problems: readonly OpProblem[];
  /** Empty when not `ok`. */
  readonly changelog: readonly ChangeLine[];
}
