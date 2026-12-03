/**
 * The protocol documents this package consumes (`ui-tree`, `slot-response`), typed by
 * `@adaptive/protocol` and the limits the browser validator enforces.
 *
 * Types are **type-only** re-exports: `@adaptive/protocol`'s runtime entry point pulls in Ajv
 * (which compiles validators with `new Function`, forbidden under a strict CSP) and its hashing
 * code, none of which belongs in a browser bundle. The constants below are therefore copies of
 * the canonical values; `protocol.test.ts` pins every one of them to `protocol/schemas` and
 * `protocol/documents.json`, so they cannot drift.
 */

import type { StackNode, TextNode, BadgeNode, AlertNode } from '@adaptive/protocol';

import type { UiTree } from './draft.ts';
import type { JsonObject } from './json.ts';

export type {
  AlertNode,
  BadgeNode,
  Binding,
  Condition,
  DataRequestTemplate,
  InputValue,
  KeyValueItem,
  KeyValueNode,
  Literal,
  SlotBinding,
  SlotPanel,
  SlotResponse,
  TextNode,
} from '@adaptive/protocol';

// Phase 2 draft: the tree and node types extended with forms, lists, buttons and record sources.
// Swap these for the canonical `@adaptive/protocol` types when P2-P lands (see draft.ts).
export type {
  ActionCall,
  ActionInputValue,
  ButtonNode,
  CheckboxNode,
  DataSource,
  Expression,
  FieldNode,
  FormNode,
  FormSubmit,
  InputNode,
  InputType,
  ListNode,
  RecordIdValue,
  RecordRef,
  RecordSource,
  SelectNode,
  SelectOption,
  StackNode,
  UiNode,
  UiTree,
  WhenNode,
} from './draft.ts';
export type { JsonArray, JsonObject, JsonValue } from './json.ts';

/** Protocol major version the renderer understands (`ui-tree.protocol`). */
export const UI_PROTOCOL_VERSION = 1 as const;

export type StackGap = NonNullable<StackNode['gap']>;
export type TextTone = NonNullable<TextNode['tone']>;
export type BadgeTone = NonNullable<BadgeNode['tone']>;
export type AlertTone = AlertNode['tone'];

/**
 * A panel that passed `validatePanel`: a protocol `SlotPanel` (with the Phase 2 tree) whose
 * resource outputs are known to be plain JSON objects, and whose bound records are JSON objects
 * or `null` (missing).
 */
export interface ValidPanel {
  readonly feature: string;
  readonly panelId: string;
  readonly diagnosticId: string;
  readonly tree: UiTree;
  readonly data: Readonly<Record<string, JsonObject | null>>;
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
 * (`@adaptive/protocol` `MAX_*` constants) and `protocol/documents.json` (`slot-response`).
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
