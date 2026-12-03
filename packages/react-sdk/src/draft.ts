/**
 * **Phase 2 draft contracts** (`docs/plans/phase2-shared-contracts.md` §3, §4, §6), kept in this
 * one module until P2-P publishes the canonical schemas.
 *
 * Everything the browser needs from the draft lives here: the extended `ui-tree` types (record
 * data sources, `form`, `checkbox`, `input`, `select`, `list`, `button`), their limits and
 * patterns, and the submit request bodies. At merge with P2-P:
 *
 * 1. Replace the types below with type-only re-exports from `@adaptive/protocol` (the generated
 *    `UiTree`, `UiNode`, node and request types) in `protocol.ts`.
 * 2. Move {@link DRAFT_LIMITS} and the patterns into `LIMITS` / `protocol.ts` and pin each one to
 *    `protocol/schemas` in `protocol.test.ts`, like the Phase 1 copies.
 * 3. The shared `ui-tree` and `slot-response` fixtures are already run by `conformance.test.ts`;
 *    new request documents are picked up by its `SUBMIT_DOCUMENTS` hook. Delete
 *    `draft-fixtures/` once the canonical fixtures cover the same cases.
 *
 * Choices the draft leaves open (all tentative; see the package README, "Forms"):
 * - a bound record's `version` is read from its top-level `version` member;
 * - `form.<name>` binds are accepted for any field-shaped name (the browser never evaluates them);
 * - button triggers post `{ action, trigger }` (the button's tree pointer) to the submit route.
 */

import type {
  AlertNode,
  BadgeNode,
  Binding,
  DataRequestTemplate,
  KeyValueNode,
  Literal,
  SlotBinding,
  StackNode as Phase1StackNode,
  TextNode,
  WhenNode as Phase1WhenNode,
} from '@adaptive/protocol';

import type { JsonObject } from './json.ts';

// --- ui-tree additions (§3) --------------------------------------------------------------------

/** A record id in a data source or `saveRecord`: a literal id or a `slot.*` binding. */
export type RecordIdValue = string | SlotBinding;

/** `{ collection, id }`: one record of one of the feature's collections. */
export interface RecordRef {
  readonly collection: string;
  readonly id: RecordIdValue;
}

/** A `data` entry that reads one feature-storage record. A missing record binds as `null`. */
export interface RecordSource {
  readonly record: RecordRef;
}

/** A `data` entry: a host resource call (Phase 1) or a feature-storage record (Phase 2). */
export type DataSource = DataRequestTemplate | RecordSource;

/** A value in an action's `input`: a literal or a binding (`slot.*`, `data.*`, `form.*`). */
export type ActionInputValue = Literal | Binding;

/** The host action a form calls after saving, or a button triggers. */
export interface ActionCall {
  readonly name: string;
  readonly input: Readonly<Record<string, ActionInputValue>>;
}

/** What a form does on submit. At least one of the two is present. */
export interface FormSubmit {
  readonly saveRecord?: RecordRef;
  readonly thenAction?: ActionCall;
}

export interface FormNode {
  readonly type: 'form';
  /** Kebab-case, unique in the tree. Sent as `formId`. */
  readonly id: string;
  readonly submit: FormSubmit;
  readonly children: readonly UiNode[];
  readonly submitLabel?: string;
}

export interface CheckboxNode {
  readonly type: 'checkbox';
  readonly name: string;
  readonly label: string;
  readonly value?: Expression;
}

export type InputType = 'text' | 'number';

export interface InputNode {
  readonly type: 'input';
  readonly name: string;
  readonly label: string;
  readonly inputType: InputType;
  /** Text inputs only, 1 to 500. */
  readonly maxLength?: number;
  /** Number inputs only. */
  readonly min?: number;
  /** Number inputs only. */
  readonly max?: number;
  readonly value?: Expression;
}

export interface SelectOption {
  readonly value: string;
  readonly label: string;
}

export interface SelectNode {
  readonly type: 'select';
  readonly name: string;
  readonly label: string;
  readonly options: readonly SelectOption[];
  readonly value?: Expression;
}

export interface ListNode {
  readonly type: 'list';
  /** Binds an array; at most {@link DRAFT_LIMITS.maxListItems} items are rendered. */
  readonly items: Binding;
  /** Rendered once per item; binds inside may use `item.*`. */
  readonly item: UiNode;
}

export interface ButtonNode {
  readonly type: 'button';
  readonly label: string;
  readonly action: string;
  /** Literals, `slot.*` or `data.*` bindings; the host server evaluates them, never the browser. */
  readonly input: Readonly<Record<string, Literal | Binding>>;
  /** Asked before the action runs. */
  readonly confirm?: string;
}

/** Phase 1 `stack`, holding the extended node union. */
export interface StackNode extends Omit<Phase1StackNode, 'children'> {
  readonly children: readonly UiNode[];
}

/** Phase 1 `when`, holding the extended node union. */
export interface WhenNode extends Omit<Phase1WhenNode, 'then' | 'else'> {
  readonly then: UiNode;
  readonly else?: UiNode;
}

export type FieldNode = CheckboxNode | InputNode | SelectNode;

/** One UI node of the Phase 2 catalog, discriminated by `type`. */
export type UiNode =
  | StackNode
  | TextNode
  | BadgeNode
  | AlertNode
  | KeyValueNode
  | WhenNode
  | FormNode
  | CheckboxNode
  | InputNode
  | SelectNode
  | ListNode
  | ButtonNode;

/** A `ui-tree` with Phase 2 data sources and nodes. */
export interface UiTree {
  readonly protocol: 1;
  readonly data: Readonly<Record<string, DataSource>>;
  readonly root: UiNode;
}

/** A literal or a binding (`data.*`, `slot.*`, and `item.*` inside list items). */
export type Expression = Literal | Binding;

// --- Limits and patterns (§3, §6) --------------------------------------------------------------

export const DRAFT_LIMITS: Readonly<{
  /** Forms in one tree. */
  maxForms: number;
  /** Field nodes (checkbox, input, select) in one form. */
  maxFormFields: number;
  /** `record` data sources in one tree. */
  maxRecordSources: number;
  /** Options of one `select`. */
  maxSelectOptions: number;
  /** Upper bound of an input's `maxLength` (and the default when it has none). */
  maxInputLength: number;
  /** Items of one `list` that are rendered; the rest are left out. */
  maxListItems: number;
  /** UTF-8 bytes of a submit request body. */
  maxSubmitBytes: number;
  /** Children of one `form` (the `stack` bound). */
  maxFormChildren: number;
}> = {
  maxForms: 4,
  maxFormFields: 32,
  maxRecordSources: 4,
  maxSelectOptions: 32,
  maxInputLength: 500,
  maxListItems: 100,
  maxSubmitBytes: 16 * 1024,
  maxFormChildren: 50,
};

/** Form field names (`name`), also the keys of submitted `values`. */
export const FIELD_NAME_PATTERN: RegExp = /^[a-z][a-zA-Z0-9]{0,31}$/;

/** Collection names in the feature's storage declaration. */
export const COLLECTION_NAME_PATTERN: RegExp = /^[a-z][a-zA-Z0-9]{0,31}$/;

/** Record ids managed by the SDK. */
export const RECORD_ID_PATTERN: RegExp = /^[A-Za-z0-9_-]{1,64}$/;

/** Form ids: kebab-case like panel ids, at most 64 characters. */
export const FORM_ID_PATTERN: RegExp = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** `item.*` binds, allowed only inside a list's `item` node. */
export const ITEM_BIND_PATH_PATTERN: RegExp = /^item(\.[A-Za-z][A-Za-z0-9]*){1,6}$/;

/** `form.<name>` binds, allowed only in a form's `thenAction.input`. */
export const FORM_BIND_PATH_PATTERN: RegExp = /^form\.[a-z][a-zA-Z0-9]{0,31}$/;

/** Idempotency keys: 128 random bits as 32 lower-case hex characters. */
export const IDEMPOTENCY_KEY_PATTERN: RegExp = /^[0-9a-f]{32}$/;

// --- Submit requests (§4) ----------------------------------------------------------------------

/** Body of `POST /api/adaptive/submit` for a form (§4, verbatim). */
export interface FormSubmitBody {
  readonly slot: string;
  readonly slotContext: JsonObject;
  readonly feature: string;
  readonly panelId: string;
  readonly formId: string;
  readonly values: JsonObject;
  /** Version of the bound record, or `null` when there is none (the record must not exist). */
  readonly expectedVersion: number | null;
  readonly idempotencyKey: string;
}

/**
 * Body of `POST /api/adaptive/submit` for a `button` (**P2-U proposal**, not in the draft). The
 * server finds the button at `trigger` (a JSON pointer into its own re-resolved tree), checks it
 * names `action`, and evaluates the button's `input` itself.
 */
export interface ActionTriggerBody {
  readonly slot: string;
  readonly slotContext: JsonObject;
  readonly feature: string;
  readonly panelId: string;
  readonly action: string;
  readonly trigger: string;
  readonly idempotencyKey: string;
}

/**
 * The version of a bound record (panel `data` for a `record` source): its top-level `version`
 * when that is an integer ≥ 1, otherwise `null` (no record, or none the browser can read).
 */
export function recordVersion(record: unknown): number | null {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return null;
  const version: unknown = Reflect.get(record, 'version');
  return typeof version === 'number' && Number.isSafeInteger(version) && version >= 1
    ? version
    : null;
}
