/**
 * Local copy of the Phase 1 **draft** wire shapes this package consumes
 * (`docs/plans/phase1-shared-contracts.md` §3 UI tree, §4 slot response).
 *
 * P1-P owns the canonical `ui-tree` and slot-response schemas in `protocol/`. When they land, the
 * types below are replaced by type-only imports from `@adaptive/protocol` (never its Ajv
 * validators: they would bloat the browser bundle and need `new Function` under CSP). The limits
 * and patterns below must then match the canonical schema; `validate.ts` is the only consumer.
 *
 * Everything in this file is types and constants only, so it adds nothing to the bundle beyond
 * the constants the validator uses.
 */

/** Protocol major version the renderer understands (`ui-tree.protocol`). */
export const UI_PROTOCOL_VERSION = 1 as const;

// --- Expressions and conditions (draft §3) -----------------------------------------------------

/** `{ "bind": "data.job.status" }`. Resolved against `{ data, slot }`; missing values are `null`. */
export interface Binding {
  readonly bind: string;
}

/** Literal (string under the `message` rules, finite number, boolean, null) or a binding. */
export type Expression = string | number | boolean | null | Binding;

export type Condition =
  | { readonly eq: readonly [Expression, Expression] }
  | { readonly ne: readonly [Expression, Expression] }
  | { readonly gt: readonly [Expression, number] }
  | { readonly lt: readonly [Expression, number] }
  | { readonly truthy: Expression }
  | { readonly not: Condition }
  | { readonly all: readonly Condition[] }
  | { readonly any: readonly Condition[] };

// --- Nodes (draft §3) --------------------------------------------------------------------------

export type StackGap = 'sm' | 'md' | 'lg';
export type TextTone = 'default' | 'muted' | 'strong';
export type BadgeTone = 'neutral' | 'success' | 'warning' | 'danger';
export type AlertTone = 'info' | 'success' | 'warning' | 'danger';

export interface StackNode {
  readonly type: 'stack';
  readonly children: readonly UiNode[];
  readonly gap?: StackGap;
}

export interface TextNode {
  readonly type: 'text';
  readonly value: Expression;
  readonly tone?: TextTone;
}

export interface BadgeNode {
  readonly type: 'badge';
  readonly value: Expression;
  readonly tone?: BadgeTone;
}

/**
 * Draft ambiguity: §3 lists `body` and `title` without a type. The renderer accepts any
 * expression (a superset of a plain string); align with P1-P's schema.
 */
export interface AlertNode {
  readonly type: 'alert';
  readonly tone: AlertTone;
  readonly body: Expression;
  readonly title?: Expression;
}

/** Draft ambiguity: `label` is treated as a literal string, `value` as an expression. */
export interface KeyValueItem {
  readonly label: string;
  readonly value: Expression;
}

export interface KeyValueNode {
  readonly type: 'keyValue';
  readonly items: readonly KeyValueItem[];
}

export interface WhenNode {
  readonly type: 'when';
  readonly test: Condition;
  readonly then: UiNode;
  readonly else?: UiNode;
}

export type UiNode = StackNode | TextNode | BadgeNode | AlertNode | KeyValueNode | WhenNode;

export type UiNodeType = UiNode['type'];

/** A resource call the panel needs, resolved by the host server (never by the browser). */
export interface DataRequest {
  readonly resource: string;
  readonly input?: Readonly<Record<string, unknown>>;
}

/** `ui-tree` document. */
export interface UiTree {
  readonly protocol: typeof UI_PROTOCOL_VERSION;
  readonly data?: Readonly<Record<string, DataRequest>>;
  readonly root: UiNode;
}

// --- Same-origin slot response (draft §4) ------------------------------------------------------

/** JSON value as delivered by the host route (resource outputs, slot context). */
export type JsonValue = string | number | boolean | null | JsonArray | JsonObject;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}
export type JsonArray = readonly JsonValue[];

export interface SlotPanel {
  readonly feature: string;
  readonly panelId: string;
  /** 32 lowercase hex characters; shown in the error fallback and logged by the host server. */
  readonly diagnosticId: string;
  readonly tree: UiTree;
  /** Resource outputs keyed by the tree's `data` names, already authorized by the host. */
  readonly data: JsonObject;
}

/** Body of the same-origin route's response. Panels are validated one by one before rendering. */
export interface SlotResponse {
  readonly panels: readonly unknown[];
}

// --- Limits and patterns (draft §3, protocol/README.md) ----------------------------------------

export const LIMITS: {
  readonly maxNodes: 200;
  readonly maxDepth: 12;
  readonly maxConditionDepth: 4;
  readonly maxTreeBytes: number;
  readonly maxStringCodePoints: 500;
  readonly maxPanels: 32;
  readonly maxResponseBytes: number;
} = {
  maxNodes: 200,
  maxDepth: 12,
  maxConditionDepth: 4,
  /** 16 KiB serialized (UTF-8 bytes of `JSON.stringify(tree)`). */
  maxTreeBytes: 16 * 1024,
  maxStringCodePoints: 500,
  /** Not in the draft: a local guard against a runaway response. */
  maxPanels: 32,
  /** Not in the draft: a local guard on the response body before parsing (1 MiB). */
  maxResponseBytes: 1024 * 1024,
};

/** `^(data|slot)(\.[A-Za-z][A-Za-z0-9]*){1,6}$` from the draft. */
export const BIND_PATH_PATTERN: RegExp = /^(?:data|slot)(?:\.[A-Za-z][A-Za-z0-9]*){1,6}$/;

/** The `message` pattern from `protocol/schemas/common.schema.json`. */
export const MESSAGE_PATTERN: RegExp =
  // oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
  /^[^\u0000-\u001F\u007F-\u009F\u200B\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E01EF}]*$/u;

/** `featureId` from `common.schema.json` (kebab-case, at most 64 characters). */
export const FEATURE_ID_PATTERN: RegExp = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Draft ambiguity: no pattern for `panelId` yet. Accepts kebab-case and lowerCamelCase. */
export const PANEL_ID_PATTERN: RegExp = /^[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*$/;

/** `traceId`-style 128-bit id: 32 lowercase hex characters. */
export const DIAGNOSTIC_ID_PATTERN: RegExp = /^[0-9a-f]{32}$/;

/** `primitiveName` from `common.schema.json` (slot and resource names). */
export const PRIMITIVE_NAME_PATTERN: RegExp = /^[a-z][a-z0-9]*(?:\.[a-z][A-Za-z0-9]*){1,7}$/;

/** Keys under `ui-tree.data` (they become the second segment of `data.<name>` bindings). */
export const DATA_KEY_PATTERN: RegExp = /^[A-Za-z][A-Za-z0-9]*$/;
