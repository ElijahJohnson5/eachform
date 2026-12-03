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

import type { SlotPanel, StackNode, TextNode, BadgeNode, AlertNode } from '@adaptive/protocol';

export type {
  AlertNode,
  BadgeNode,
  Binding,
  Condition,
  DataRequestTemplate,
  Expression,
  InputValue,
  KeyValueItem,
  KeyValueNode,
  Literal,
  SlotBinding,
  SlotPanel,
  SlotResponse,
  StackNode,
  TextNode,
  UiNode,
  UiTree,
  WhenNode,
} from '@adaptive/protocol';

/** Protocol major version the renderer understands (`ui-tree.protocol`). */
export const UI_PROTOCOL_VERSION = 1 as const;

export type StackGap = NonNullable<StackNode['gap']>;
export type TextTone = NonNullable<TextNode['tone']>;
export type BadgeTone = NonNullable<BadgeNode['tone']>;
export type AlertTone = AlertNode['tone'];

// --- Plain JSON ---------------------------------------------------------------------------------

/** JSON value as delivered by the host route (resource outputs, slot context). */
export type JsonValue = string | number | boolean | null | JsonArray | JsonObject;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}
export type JsonArray = readonly JsonValue[];

/**
 * A panel that passed `validatePanel`: a protocol {@link SlotPanel} whose resource outputs are
 * known to be plain JSON objects.
 */
export interface ValidPanel extends SlotPanel {
  readonly data: Readonly<Record<string, JsonObject>>;
}

/**
 * Envelope of the same-origin route's response. Its panels are validated one by one before
 * rendering, so one bad panel cannot hide the others.
 */
export interface SlotResponseEnvelope {
  readonly panels: readonly unknown[];
}

// --- Limits and patterns (copies; pinned by protocol.test.ts) ----------------------------------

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
