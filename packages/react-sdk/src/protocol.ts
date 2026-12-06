/**
 * The protocol documents this package consumes and produces (`ui-tree`, `slot-response`,
 * `feature-record`, `submit-request`, `submit-response`, `submit-problem`), typed by
 * `@eachform/protocol` and the limits the browser validator enforces.
 *
 * Types are **type-only** re-exports: `@eachform/protocol`'s runtime entry point pulls in Ajv
 * (which compiles validators with `new Function`, forbidden under a strict CSP) and its hashing
 * code, none of which belongs in a browser bundle. The constants below are therefore copies of
 * the canonical values; `protocol.test.ts` pins every one of them to `protocol/schemas`,
 * `protocol/documents.json` and the semantic `MAX_*` constants, so they cannot drift.
 */

import type {
  AlertNode,
  BadgeNode,
  CheckboxNode,
  KindFieldNode,
  NumberInputNode,
  SelectNode,
  StackNode,
  TextInputNode,
  TextNode,
  UiTree,
} from '@eachform/protocol';

import type { JsonObject } from './json.ts';

export type {
  AlertNode,
  BadgeNode,
  BlockReason,
  Binding,
  BoardColumn,
  BoardLink,
  BoardMove,
  BoardMoveRequest,
  BoardNode,
  ButtonInputValue,
  ButtonNode,
  ButtonPress,
  CheckboxNode,
  CreateRecord,
  Condition,
  CurrentRecord,
  DataRequestTemplate,
  DateInputNode,
  DateTimeInputNode,
  DataSource,
  Expression,
  FeatureRecord,
  FieldError,
  FormBinding,
  FormNode,
  FormSubmission,
  FormSubmit,
  InputValue,
  ItemBinding,
  Aggregate,
  KeyValueItem,
  KeyValueNode,
  KindFieldNode,
  LinkNode,
  ListNode,
  Literal,
  Measure,
  MoneyInputNode,
  NumberFormat,
  NumberInputNode,
  PageSubmitRequest,
  QueryOrder,
  QueryTemplate,
  RecordIdValue,
  RecordLocator,
  RecordQuery,
  RecordSource,
  ReferenceOptions,
  ReferenceSelectNode,
  ScalarLiteral,
  SelectNode,
  SelectOption,
  SlotBinding,
  SlotPanel,
  SlotResponse,
  StackNode,
  SubmitRequest,
  SubmitResponse,
  SummaryGroup,
  SummaryLink,
  SummaryNode,
  SummaryTile,
  TextAreaNode,
  TextInputNode,
  TextNode,
  ThenAction,
  ThenActionValue,
  UiNode,
  UiTree,
  ValueFormat,
  WhenNode,
} from '@eachform/protocol';
export type { SubmitProblem as SubmitProblemDocument } from '@eachform/protocol';
export type { JsonArray, JsonObject, JsonValue } from './json.ts';

/** A text or number `input` node. */
export type InputNode = TextInputNode | NumberInputNode;
export type InputType = InputNode['inputType'];
/** A form field node. */
export type FieldNode = CheckboxNode | InputNode | SelectNode | KindFieldNode;

/** Protocol major version the renderer understands (`ui-tree.protocol`). */
export const UI_PROTOCOL_VERSION = 1 as const;

export type StackGap = NonNullable<StackNode['gap']>;
export type TextTone = NonNullable<TextNode['tone']>;
export type BadgeTone = NonNullable<BadgeNode['tone']>;
export type AlertTone = AlertNode['tone'];

/**
 * A panel that passed `validatePanel`: a protocol `SlotPanel` whose resource outputs are known
 * to be plain JSON objects, whose record keys hold a valid `feature-record` (`{ id, version,
 * createdAt, updatedAt, updatedBy, body }`) or `null` (no record), whose query keys hold
 * `{ items, truncated }` (valid `feature-record`s and a boolean), and whose aggregate query keys
 * hold `{ measures, truncated }` ({@link AggregateValue}).
 */
export interface ValidPanel {
  readonly feature: string;
  readonly panelId: string;
  readonly diagnosticId: string;
  readonly tree: UiTree;
  readonly data: Readonly<Record<string, JsonObject | null>>;
  /** Per board with moves: whether the actor may move cards at all (ADR-0038). */
  readonly boards?: Readonly<Record<string, { readonly canMove: boolean }>>;
  /** The request's day (ADR-0037), present when the tree binds `now.today`. */
  readonly now?: { readonly today: string; readonly timeZone: string };
}

/** What one measure of an aggregate query binds to (ADR-0036). */
export interface MeasureValue {
  /** The total; `null` when a sum is not a safe number. */
  readonly value: number | null;
  /** Grouped measures: the largest groups, larger value first (a missing field's key is null). */
  readonly groups?: readonly {
    readonly key: string | number | boolean | null;
    readonly value: number;
  }[];
  /** Grouped measures: how many groups did not make the top, and their total. */
  readonly otherGroups?: number;
  readonly otherValue?: number;
}

/** What an aggregate query's data key binds to: per measure key, its value. */
export interface AggregateValue {
  readonly measures: Readonly<Record<string, MeasureValue>>;
  /** The scan stopped early: every number is a lower bound. */
  readonly truncated: boolean;
}

/**
 * Envelope of the same-origin route's response. Its panels are validated one by one before
 * rendering, so one bad panel cannot hide the others.
 */
export interface SlotResponseEnvelope {
  readonly panels: readonly unknown[];
}

// --- Limits and patterns (copies; pinned by protocol.test.ts) ----------------------------------

/**
 * Limits from `protocol/schemas` (`ui-tree`, `slot-response`, `common`), the semantic stage
 * (`@eachform/protocol` `MAX_*` constants) and `protocol/documents.json` (`slot-response`).
 */
export const LIMITS: Readonly<{
  /** Nodes in one tree (semantic). */
  maxNodes: number;
  /** Node depth; the root is depth 1 (semantic). */
  maxDepth: number;
  /** Condition nesting; a `when` test is depth 1 (semantic). */
  maxConditionDepth: number;
  /** UTF-8 bytes of a tree in canonical (RFC 8785) form (semantic). */
  maxTreeBytes: number;
  /** Unicode code points in a `message` string (literals, alert text, labels). */
  maxStringCodePoints: number;
  /** Keys in a tree's `data` and a panel's `data`. */
  maxDataKeys: number;
  /** Fields in one resource call's `input`. */
  maxInputFields: number;
  /** Children of one `stack`. */
  maxStackChildren: number;
  /** Rows of one `keyValue`. */
  maxKeyValueItems: number;
  /** Conditions in one `all` or `any`. */
  maxConditions: number;
  /** Characters in a bind path. */
  maxBindLength: number;
  /** Characters in a feature ID, panel ID, data key or input field name. */
  maxIdLength: number;
  /** Characters in a primitive (slot, resource) name. */
  maxPrimitiveNameLength: number;
  /** Panels in one slot response. */
  maxPanels: number;
  /** UTF-8 bytes of a slot response body, checked before parsing. */
  maxResponseBytes: number;
  /** Nesting depth of a slot response body, checked before parsing. */
  maxResponseDepth: number;
  /** `record` and `query` data sources together in one tree (semantic). */
  maxRecordSources: number;
  /** Largest `limit` of a record query, and the most records its result holds. */
  maxQueryLimit: number;
  /** Fields in one record query's `where`. */
  maxWhereFields: number;
  /** Fields in one `createRecord.set`. */
  maxSetFields: number;
  /** Route context entries of one `link`. */
  maxLinkContext: number;
  /** Characters of a page slug. */
  maxSlugLength: number;
  /** Forms in one tree (semantic). */
  maxForms: number;
  /** Field nodes (checkbox, input, select) in one form (semantic). */
  maxFormFields: number;
  /** Buttons in one tree (semantic). */
  maxButtons: number;
  /** Children of one `form`. */
  maxFormChildren: number;
  /** Options of one `select`. */
  maxSelectOptions: number;
  /** Code points of a select option value. */
  maxOptionValueLength: number;
  /** Upper bound of a text input's `maxLength`, and its default. */
  maxInputLength: number;
  /** Items of one `list` that are rendered; the rest are left out (renderer rule). */
  maxListItems: number;
  /** Canonical UTF-8 bytes of a record body (semantic). */
  maxRecordBodyBytes: number;
  /** Characters of a collection name, field name or record id. */
  maxNameLength: number;
  /** Characters of a record id. */
  maxRecordIdLength: number;
  /** UTF-8 bytes of a submit request body, checked before sending. */
  maxSubmitBytes: number;
  /** Nesting depth of a submit request body. */
  maxSubmitDepth: number;
  /** Values in one form submission. */
  maxSubmittedValues: number;
  /** Code points of a submitted string value. */
  maxSubmittedStringLength: number;
  /** Field errors in one problem response. */
  maxFieldErrors: number;
  /** Guard reasons in one problem response. */
  maxBlockReasons: number;
  /** Characters of a problem `type`. */
  maxProblemTypeLength: number;
  /** Characters of an opaque id (a record's `updatedBy`). */
  maxOpaqueIdLength: number;
  /** Largest protocol integer (2^53 − 1). */
  maxSafeInteger: number;
  /** Measures of one aggregate query. */
  maxMeasures: number;
  /** Tiles of one `summary`. */
  maxSummaryTiles: number;
  /** Groups (breakdowns) of one `summary`. */
  maxSummaryGroups: number;
  /** Largest `top` of a grouped measure. */
  maxGroupTop: number;
  /** Groups a grouped measure returns when it sets no `top` (semantic). */
  defaultGroupTop: number;
  /** Entries of a summary group's `options` (key labels). */
  maxGroupOptions: number;
  /** Characters of a summary group option key. */
  maxGroupOptionKeyLength: number;
  /** Boards in one tree (semantic). */
  maxBoards: number;
  /** Columns of one board. */
  maxBoardColumns: number;
  /** Moves of one board, and `from` values of one move. */
  maxBoardMoves: number;
  /** Fields a board card shows under its title. */
  maxBoardFields: number;
  /** Links of one board card. */
  maxBoardLinks: number;
  /** Largest `columnLimit` of a board. */
  maxColumnLimit: number;
  /** Cards per column when a board sets no `columnLimit` (semantic). */
  defaultColumnLimit: number;
}> = {
  maxNodes: 200,
  maxDepth: 12,
  maxConditionDepth: 4,
  maxTreeBytes: 16 * 1024,
  maxStringCodePoints: 500,
  maxDataKeys: 8,
  maxInputFields: 32,
  maxStackChildren: 50,
  maxKeyValueItems: 50,
  maxConditions: 16,
  maxBindLength: 256,
  maxIdLength: 64,
  maxPrimitiveNameLength: 128,
  maxPanels: 16,
  maxResponseBytes: 1024 * 1024,
  maxResponseDepth: 64,
  maxRecordSources: 4,
  maxQueryLimit: 50,
  maxWhereFields: 2,
  maxSetFields: 8,
  maxLinkContext: 8,
  maxSlugLength: 64,
  maxForms: 4,
  maxFormFields: 32,
  maxButtons: 16,
  maxFormChildren: 50,
  maxSelectOptions: 32,
  maxOptionValueLength: 64,
  maxInputLength: 500,
  maxListItems: 100,
  maxRecordBodyBytes: 64 * 1024,
  maxNameLength: 32,
  maxRecordIdLength: 64,
  maxSubmitBytes: 16 * 1024,
  maxSubmitDepth: 16,
  maxSubmittedValues: 32,
  maxSubmittedStringLength: 10_000,
  maxFieldErrors: 32,
  maxBlockReasons: 16,
  maxProblemTypeLength: 256,
  maxOpaqueIdLength: 128,
  maxSafeInteger: Number.MAX_SAFE_INTEGER,
  maxMeasures: 8,
  maxSummaryTiles: 6,
  maxSummaryGroups: 2,
  maxGroupTop: 12,
  defaultGroupTop: 6,
  maxGroupOptions: 32,
  maxGroupOptionKeyLength: 64,
  maxBoards: 2,
  maxBoardColumns: 12,
  maxBoardMoves: 12,
  maxBoardFields: 4,
  maxBoardLinks: 2,
  maxColumnLimit: 20,
  defaultColumnLimit: 6,
};

// Patterns are the schemas' `pattern` strings verbatim (`.source` is compared in the tests).

/** `binding.bind` in `ui-tree.schema.json`: `data.<key>…` or `slot.<field>…`. */
export const BIND_PATH_PATTERN: RegExp = /^(data|slot)(\.[A-Za-z][A-Za-z0-9]*){1,6}$/;

/** `slotBinding.bind` in `ui-tree.schema.json`: resource inputs bind the slot context only. */
export const SLOT_BIND_PATH_PATTERN: RegExp = /^slot(\.[A-Za-z][A-Za-z0-9]*){1,6}$/;

/** `message` in `common.schema.json`: no controls, separators, bidi overrides or invisibles. */
export const MESSAGE_PATTERN: RegExp =
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  /^[^\u0000-\u001F\u007F-\u009F\u200B\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E01EF}]*$/u;

/** `featureId` in `common.schema.json` (kebab-case). */
export const FEATURE_ID_PATTERN: RegExp = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** `panelId` in `common.schema.json` (kebab-case). */
export const PANEL_ID_PATTERN: RegExp = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** `diagnosticId` in `common.schema.json`: 32 lower-case hex characters. */
export const DIAGNOSTIC_ID_PATTERN: RegExp = /^[0-9a-f]{32}$/;

/** `primitiveName` in `common.schema.json` (slot and resource names). */
export const PRIMITIVE_NAME_PATTERN: RegExp = /^[a-z][a-z0-9]*(\.[a-z][A-Za-z0-9]*){1,7}$/;

/** `dataKey` in `ui-tree.schema.json` (lowerCamelCase); the second segment of `data.*` binds. */
export const DATA_KEY_PATTERN: RegExp = /^[a-z][A-Za-z0-9]*$/;

/** `inputField` in `ui-tree.schema.json`: a top-level field of a resource input. */
export const INPUT_FIELD_PATTERN: RegExp = /^[A-Za-z][A-Za-z0-9_]*$/;

/** `fieldName` in `common.schema.json`: form field names, also the keys of submitted `values`. */
export const FIELD_NAME_PATTERN: RegExp = /^[a-z][a-zA-Z0-9]{0,31}$/;

/** `collectionName` in `common.schema.json`. */
export const COLLECTION_NAME_PATTERN: RegExp = /^[a-z][a-zA-Z0-9]{0,31}$/;

/** `pageSlug` in `common.schema.json`: a `link` node's target page. */
export const PAGE_SLUG_PATTERN: RegExp = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** A contract component's name (`componentName`): a region layout's host block (ADR-0031). */
export const COMPONENT_NAME_PATTERN: RegExp = /^[a-z][A-Za-z0-9]*$/;
/** Most cells side by side in a region layout's `columns` row. */
export const MAX_COLUMNS = 3;

/** `recordId` in `common.schema.json`. */
export const RECORD_ID_PATTERN: RegExp = /^[A-Za-z0-9_-]{1,64}$/;

/** `triggerId` in `common.schema.json`: form and button ids (kebab-case, one namespace). */
export const TRIGGER_ID_PATTERN: RegExp = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** `measureKey` in `ui-tree.schema.json`: the name of a measure of an aggregate query. */
export const MEASURE_KEY_PATTERN: RegExp = /^[a-z][A-Za-z0-9]{0,31}$/;

/** `currencyCode` in `common.schema.json`: an ISO 4217 alphabetic code. */
export const CURRENCY_CODE_PATTERN: RegExp = /^[A-Z]{3}$/;

/** `itemBinding.bind` in `ui-tree.schema.json`: `item` or `item.<field>…`, only in list items. */
export const ITEM_BIND_PATH_PATTERN: RegExp = /^item(\.[A-Za-z][A-Za-z0-9]*){0,6}$/;

/**
 * `formBinding.bind` in `ui-tree.schema.json`: in a form's `thenAction.input`, and (ADR-0037) in
 * its `when` tests, `requiredWhen`s and displays.
 */
export const FORM_BIND_PATH_PATTERN: RegExp = /^form\.[a-z][a-zA-Z0-9]{0,31}$/;

/** `nowBinding.bind` in `ui-tree.schema.json`: the request's day (ADR-0037). */
export const NOW_BIND_PATH = 'now.today';

/** Computations (ADR-0037): nesting (semantic) and operands of `add` (schema). */
export const COMPUTATION_LIMITS: Readonly<{ maxDepth: number; maxAddOperands: number }> = {
  maxDepth: 6,
  maxAddOperands: 8,
};

/** `idempotencyKey` in `common.schema.json`: 128 random bits as 32 lower-case hex characters. */
export const IDEMPOTENCY_KEY_PATTERN: RegExp = /^[0-9a-f]{32}$/;

/** `timestamp` in `common.schema.json`: `toISOString` output, UTC with milliseconds. */
export const TIMESTAMP_PATTERN: RegExp =
  /^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$/;

/** `opaqueId` in `common.schema.json` (a record's `updatedBy`). */
export const OPAQUE_ID_PATTERN: RegExp = /^[A-Za-z0-9][A-Za-z0-9._:@|/+=-]*$/;

/** `traceId` in `common.schema.json`. */
export const TRACE_ID_PATTERN: RegExp = /^[0-9a-f]{32}$/;

/** `reasonCode` in `common.schema.json` (guard reasons in a problem). */
export const REASON_CODE_PATTERN: RegExp = /^[a-z0-9_.-]{1,64}$/;

/** `problemCode` in `submit-problem.schema.json`. */
export const PROBLEM_CODE_PATTERN: RegExp = /^[a-z][a-z0-9_]{0,63}$/;

/** `type` in `submit-problem.schema.json`: printable ASCII, no spaces. */
export const PROBLEM_TYPE_PATTERN: RegExp = /^[\x21-\x7E]+$/;

// --- Field kinds (ADR-0035; copies, pinned by protocol.test.ts) --------------------------------

/** Bounds of the field kind nodes and formats in `ui-tree.schema.json`. */
export const KIND_LIMITS: Readonly<{
  /** Upper bound of a text area's `maxLength`. */
  maxTextAreaLength: number;
  /** Characters of an entity name and of a reference option member name. */
  maxEntityNameLength: number;
}> = { maxTextAreaLength: 10_000, maxEntityNameLength: 64 };

/** `dataBinding.bind`: reference options come from data the page read, never the slot. */
export const DATA_BIND_PATH_PATTERN: RegExp = /^data(\.[A-Za-z][A-Za-z0-9]*){1,6}$/;

/** `entityName`: an entity of the host catalog (`user`, `job`). */
export const ENTITY_NAME_PATTERN: RegExp = /^[a-z][A-Za-z0-9]*$/;

/** `referenceOptions.value` and `.label`: a member of each option element. */
export const OPTION_MEMBER_PATTERN: RegExp = /^[A-Za-z][A-Za-z0-9_]*$/;
