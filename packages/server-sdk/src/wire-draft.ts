/**
 * Local copies of the Phase 1 documents P1-P defines canonically on `wp/p1p-protocol`
 * (`protocol/schemas/{ui-tree,slot-request,slot-resolution,slot-response,runtime-health}.schema.json`,
 * limits from `protocol/documents.json`, semantic checks from `packages/protocol/src/semantic.ts`).
 *
 * The schema JSON below is P1-P's, verbatim except that annotations (`title`, `description`,
 * `$comment`) are stripped and the `$id`s are re-homed under a draft base, with a draft common
 * schema that adds P1-P's `panelId` and `diagnosticId` definitions.
 *
 * Swap once `@adaptive/protocol` exports these documents: delete this file and
 * `validation.ts`'s draft machinery, import the types from `@adaptive/protocol`, and replace
 * `parseDraft(name, …)`/`validateDraft(name, …)` with `parseDocument(name, …)`/
 * `validateValue(name, …)`. `BrowserSlotRequest` (the browser's `{ slot, slotContext }` body)
 * is not a protocol document and stays in this package.
 */

import { SCHEMAS, SCHEMA_BASE_URI } from '@adaptive/protocol';
import type { HostContext, Message, ProtocolMajor } from '@adaptive/protocol';

/** Pre-parse limits for one document, as in `protocol/documents.json`. */
export interface DraftLimits {
  readonly maxBytes: number;
  readonly maxDepth: number;
}

// ---------------------------------------------------------------------------------------------
// Types (names match P1-P's generated types)
// ---------------------------------------------------------------------------------------------

/** `POST /v1/resolve-slot` request body. */
export interface SlotRequest {
  readonly protocol: ProtocolMajor;
  readonly slot: string;
  readonly slotVersion: string;
  readonly context: HostContext;
  readonly slotContext: Readonly<Record<string, unknown>>;
}

/** One resource call to make in the host process, slot bindings already substituted. */
export interface DataRequest {
  readonly resource: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/** One installed panel in a `slot-resolution`. */
export interface ResolvedPanel {
  readonly feature: string;
  readonly panelId: string;
  readonly tree: UiTree;
  /** Exactly the tree's data keys, each a call to the same resource the tree declares. */
  readonly data: Readonly<Record<string, DataRequest>>;
}

/** `POST /v1/resolve-slot` response body. */
export interface SlotResolution {
  readonly generation: number;
  readonly traceId: string;
  readonly panels: readonly ResolvedPanel[];
}

/** `{ "bind": "slot.jobId" }`. */
export interface SlotBinding {
  readonly bind: string;
}

/** `{ "bind": "data.job.status" }` or `{ "bind": "slot.jobId" }`. */
export interface Binding {
  readonly bind: string;
}

export type Literal = Message | number | boolean | null;
export type Expression = Literal | Binding;
export type InputValue = Literal | SlotBinding;

export type Condition =
  | { readonly eq: readonly [Expression, Expression] }
  | { readonly ne: readonly [Expression, Expression] }
  | { readonly gt: readonly [Expression, number] }
  | { readonly lt: readonly [Expression, number] }
  | { readonly truthy: Expression }
  | { readonly not: Condition }
  | { readonly all: readonly Condition[] }
  | { readonly any: readonly Condition[] };

export type UiNode =
  | {
      readonly type: 'stack';
      readonly children: readonly UiNode[];
      readonly gap?: 'sm' | 'md' | 'lg';
    }
  | {
      readonly type: 'text';
      readonly value: Expression;
      readonly tone?: 'default' | 'muted' | 'strong';
    }
  | {
      readonly type: 'badge';
      readonly value: Expression;
      readonly tone?: 'neutral' | 'success' | 'warning' | 'danger';
    }
  | {
      readonly type: 'alert';
      readonly tone: 'info' | 'success' | 'warning' | 'danger';
      readonly body: Message;
      readonly title?: Message;
    }
  | {
      readonly type: 'keyValue';
      readonly items: readonly { readonly label: Message; readonly value: Expression }[];
    }
  | {
      readonly type: 'when';
      readonly test: Condition;
      readonly then: UiNode;
      readonly else?: UiNode;
    };

/** A resource call template in a UI tree; input values are literals or `slot.*` bindings. */
export interface DataRequestTemplate {
  readonly resource: string;
  readonly input: Readonly<Record<string, InputValue>>;
}

/** `ui-tree` document. */
export interface UiTree {
  readonly protocol: ProtocolMajor;
  /** Resource calls by data key, possibly empty (at most 8). */
  readonly data: Readonly<Record<string, DataRequestTemplate>>;
  readonly root: UiNode;
}

/** One panel returned to the browser. */
export interface SlotPanel {
  readonly feature: string;
  readonly panelId: string;
  readonly diagnosticId: string;
  readonly tree: UiTree;
  /** Exactly the tree's data keys; each value is a resource output object. */
  readonly data: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/** Same-origin route response body (`slot-response`). */
export interface SlotResponse {
  readonly panels: readonly SlotPanel[];
}

/** Body the browser posts to the same-origin route. Not a protocol document. */
export interface BrowserSlotRequest {
  readonly slot: string;
  readonly slotContext: Readonly<Record<string, unknown>>;
}

/** `GET /v1/health` while installation state is loaded. */
export interface RuntimeHealthKnown {
  readonly status: 'ok';
  readonly protocol: ProtocolMajor;
  readonly installationState: 'known';
  readonly generation: number;
  readonly runtimeVersion: string;
}

/** `GET /v1/health` while installation state is not loaded (every guard fails closed). */
export interface RuntimeHealthUnknown {
  readonly status: 'ok';
  readonly protocol: ProtocolMajor;
  readonly installationState: 'unknown';
  readonly runtimeVersion: string;
}

/** `GET /v1/health` response body. `generation` is present exactly when the state is known. */
export type RuntimeHealth = RuntimeHealthKnown | RuntimeHealthUnknown;

// ---------------------------------------------------------------------------------------------
// Limits (protocol/documents.json and packages/protocol/src/semantic.ts on wp/p1p-protocol)
// ---------------------------------------------------------------------------------------------

export const UI_TREE_LIMITS: DraftLimits = { maxBytes: 16_384, maxDepth: 32 };
export const SLOT_REQUEST_LIMITS: DraftLimits = { maxBytes: 65_536, maxDepth: 32 };
export const SLOT_RESOLUTION_LIMITS: DraftLimits = { maxBytes: 524_288, maxDepth: 64 };
export const SLOT_RESPONSE_LIMITS: DraftLimits = { maxBytes: 1_048_576, maxDepth: 64 };
export const RUNTIME_HEALTH_LIMITS: DraftLimits = { maxBytes: 4096, maxDepth: 4 };
/** Default limit for the browser's `{ slot, slotContext }` body (SDK choice, not protocol). */
export const BROWSER_SLOT_REQUEST_LIMITS: DraftLimits = { maxBytes: 16_384, maxDepth: 16 };

/** Most nodes in a UI tree. */
export const MAX_UI_TREE_NODES = 200;
/** Deepest node in a UI tree; the root is depth 1. */
export const MAX_UI_TREE_DEPTH = 12;
/** Deepest condition nesting in a `when` test; the test itself is depth 1. */
export const MAX_CONDITION_DEPTH = 4;
/** Largest canonical size of a UI tree embedded in a slot resolution or response. */
export const MAX_UI_TREE_BYTES = 16_384;

// ---------------------------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------------------------

const DRAFT_BASE = 'https://adaptive.invalid/server-sdk/draft/';

/** `$id` of each draft schema. */
export const DRAFT_SCHEMA_IDS: {
  readonly uiTree: string;
  readonly slotRequest: string;
  readonly slotResolution: string;
  readonly slotResponse: string;
  readonly runtimeHealth: string;
  readonly browserSlotRequest: string;
} = {
  uiTree: `${DRAFT_BASE}ui-tree.schema.json`,
  slotRequest: `${DRAFT_BASE}slot-request.schema.json`,
  slotResolution: `${DRAFT_BASE}slot-resolution.schema.json`,
  slotResponse: `${DRAFT_BASE}slot-response.schema.json`,
  runtimeHealth: `${DRAFT_BASE}runtime-health.schema.json`,
  browserSlotRequest: `${DRAFT_BASE}browser-slot-request.schema.json`,
};

// P1-P's canonical schemas (annotations stripped, `$id` re-homed). Kept as JSON text so the copy
// stays byte-comparable with the source.
const uiTreeJson = String.raw`{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://adaptive.invalid/server-sdk/draft/ui-tree.schema.json","type":"object","additionalProperties":false,"required":["protocol","data","root"],"properties":{"protocol":{"$ref":"common.schema.json#/$defs/protocolMajor"},"data":{"type":"object","maxProperties":8,"propertyNames":{"$ref":"#/$defs/dataKey"},"additionalProperties":{"$ref":"#/$defs/dataRequestTemplate"}},"root":{"$ref":"#/$defs/node"}},"$defs":{"dataKey":{"type":"string","maxLength":64,"pattern":"^[a-z][A-Za-z0-9]*$"},"inputField":{"type":"string","maxLength":64,"pattern":"^[A-Za-z][A-Za-z0-9_]*$"},"dataRequestTemplate":{"type":"object","additionalProperties":false,"required":["resource","input"],"properties":{"resource":{"$ref":"common.schema.json#/$defs/primitiveName"},"input":{"type":"object","maxProperties":32,"propertyNames":{"$ref":"#/$defs/inputField"},"additionalProperties":{"$ref":"#/$defs/inputValue"}}}},"inputValue":{"anyOf":[{"$ref":"#/$defs/literal"},{"$ref":"#/$defs/slotBinding"}]},"slotBinding":{"type":"object","additionalProperties":false,"required":["bind"],"properties":{"bind":{"type":"string","maxLength":256,"pattern":"^slot(\\.[A-Za-z][A-Za-z0-9]*){1,6}$"}}},"binding":{"type":"object","additionalProperties":false,"required":["bind"],"properties":{"bind":{"type":"string","maxLength":256,"pattern":"^(data|slot)(\\.[A-Za-z][A-Za-z0-9]*){1,6}$"}}},"literal":{"anyOf":[{"$ref":"common.schema.json#/$defs/message"},{"type":"number"},{"type":"boolean"},{"type":"null"}]},"expression":{"anyOf":[{"$ref":"#/$defs/literal"},{"$ref":"#/$defs/binding"}]},"condition":{"oneOf":[{"$ref":"#/$defs/eqCondition"},{"$ref":"#/$defs/neCondition"},{"$ref":"#/$defs/gtCondition"},{"$ref":"#/$defs/ltCondition"},{"$ref":"#/$defs/truthyCondition"},{"$ref":"#/$defs/notCondition"},{"$ref":"#/$defs/allCondition"},{"$ref":"#/$defs/anyCondition"}]},"eqCondition":{"type":"object","additionalProperties":false,"required":["eq"],"properties":{"eq":{"type":"array","prefixItems":[{"$ref":"#/$defs/expression"},{"$ref":"#/$defs/expression"}],"minItems":2,"items":false}}},"neCondition":{"type":"object","additionalProperties":false,"required":["ne"],"properties":{"ne":{"type":"array","prefixItems":[{"$ref":"#/$defs/expression"},{"$ref":"#/$defs/expression"}],"minItems":2,"items":false}}},"gtCondition":{"type":"object","additionalProperties":false,"required":["gt"],"properties":{"gt":{"type":"array","prefixItems":[{"$ref":"#/$defs/expression"},{"type":"number"}],"minItems":2,"items":false}}},"ltCondition":{"type":"object","additionalProperties":false,"required":["lt"],"properties":{"lt":{"type":"array","prefixItems":[{"$ref":"#/$defs/expression"},{"type":"number"}],"minItems":2,"items":false}}},"truthyCondition":{"type":"object","additionalProperties":false,"required":["truthy"],"properties":{"truthy":{"$ref":"#/$defs/expression"}}},"notCondition":{"type":"object","additionalProperties":false,"required":["not"],"properties":{"not":{"$ref":"#/$defs/condition"}}},"allCondition":{"type":"object","additionalProperties":false,"required":["all"],"properties":{"all":{"type":"array","minItems":1,"maxItems":16,"items":{"$ref":"#/$defs/condition"}}}},"anyCondition":{"type":"object","additionalProperties":false,"required":["any"],"properties":{"any":{"type":"array","minItems":1,"maxItems":16,"items":{"$ref":"#/$defs/condition"}}}},"node":{"oneOf":[{"$ref":"#/$defs/stackNode"},{"$ref":"#/$defs/textNode"},{"$ref":"#/$defs/badgeNode"},{"$ref":"#/$defs/alertNode"},{"$ref":"#/$defs/keyValueNode"},{"$ref":"#/$defs/whenNode"}]},"stackNode":{"type":"object","additionalProperties":false,"required":["type","children"],"properties":{"type":{"type":"string","const":"stack"},"children":{"type":"array","maxItems":50,"items":{"$ref":"#/$defs/node"}},"gap":{"type":"string","enum":["sm","md","lg"]}}},"textNode":{"type":"object","additionalProperties":false,"required":["type","value"],"properties":{"type":{"type":"string","const":"text"},"value":{"$ref":"#/$defs/expression"},"tone":{"type":"string","enum":["default","muted","strong"]}}},"badgeNode":{"type":"object","additionalProperties":false,"required":["type","value"],"properties":{"type":{"type":"string","const":"badge"},"value":{"$ref":"#/$defs/expression"},"tone":{"type":"string","enum":["neutral","success","warning","danger"]}}},"alertNode":{"type":"object","additionalProperties":false,"required":["type","tone","body"],"properties":{"type":{"type":"string","const":"alert"},"tone":{"type":"string","enum":["info","success","warning","danger"]},"body":{"$ref":"common.schema.json#/$defs/message"},"title":{"$ref":"common.schema.json#/$defs/message"}}},"keyValueNode":{"type":"object","additionalProperties":false,"required":["type","items"],"properties":{"type":{"type":"string","const":"keyValue"},"items":{"type":"array","maxItems":50,"items":{"$ref":"#/$defs/keyValueItem"}}}},"keyValueItem":{"type":"object","additionalProperties":false,"required":["label","value"],"properties":{"label":{"$ref":"common.schema.json#/$defs/message"},"value":{"$ref":"#/$defs/expression"}}},"whenNode":{"type":"object","additionalProperties":false,"required":["type","test","then"],"properties":{"type":{"type":"string","const":"when"},"test":{"$ref":"#/$defs/condition"},"then":{"$ref":"#/$defs/node"},"else":{"$ref":"#/$defs/node"}}}}}`;
const slotRequestJson = String.raw`{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://adaptive.invalid/server-sdk/draft/slot-request.schema.json","type":"object","additionalProperties":false,"required":["protocol","slot","slotVersion","context","slotContext"],"properties":{"protocol":{"$ref":"common.schema.json#/$defs/protocolMajor"},"slot":{"$ref":"common.schema.json#/$defs/primitiveName"},"slotVersion":{"$ref":"common.schema.json#/$defs/semver"},"context":{"$ref":"common.schema.json#/$defs/hostContext"},"slotContext":{"type":"object","additionalProperties":true}}}`;
const slotResolutionJson = String.raw`{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://adaptive.invalid/server-sdk/draft/slot-resolution.schema.json","type":"object","additionalProperties":false,"required":["generation","traceId","panels"],"properties":{"generation":{"$ref":"common.schema.json#/$defs/safeUint"},"traceId":{"$ref":"common.schema.json#/$defs/traceId"},"panels":{"type":"array","maxItems":16,"items":{"$ref":"#/$defs/panel"}}},"$defs":{"panel":{"type":"object","additionalProperties":false,"required":["feature","panelId","tree","data"],"properties":{"feature":{"$ref":"common.schema.json#/$defs/featureId"},"panelId":{"$ref":"common.schema.json#/$defs/panelId"},"tree":{"$ref":"ui-tree.schema.json"},"data":{"type":"object","maxProperties":8,"propertyNames":{"$ref":"ui-tree.schema.json#/$defs/dataKey"},"additionalProperties":{"$ref":"#/$defs/dataRequest"}}}},"dataRequest":{"type":"object","additionalProperties":false,"required":["resource","input"],"properties":{"resource":{"$ref":"common.schema.json#/$defs/primitiveName"},"input":{"type":"object","additionalProperties":true}}}}}`;
const slotResponseJson = String.raw`{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://adaptive.invalid/server-sdk/draft/slot-response.schema.json","type":"object","additionalProperties":false,"required":["panels"],"properties":{"panels":{"type":"array","maxItems":16,"items":{"$ref":"#/$defs/panel"}}},"$defs":{"panel":{"type":"object","additionalProperties":false,"required":["feature","panelId","diagnosticId","tree","data"],"properties":{"feature":{"$ref":"common.schema.json#/$defs/featureId"},"panelId":{"$ref":"common.schema.json#/$defs/panelId"},"diagnosticId":{"$ref":"common.schema.json#/$defs/diagnosticId"},"tree":{"$ref":"ui-tree.schema.json"},"data":{"type":"object","maxProperties":8,"propertyNames":{"$ref":"ui-tree.schema.json#/$defs/dataKey"},"additionalProperties":{"$ref":"#/$defs/resourceOutput"}}}},"resourceOutput":{"type":"object","additionalProperties":true}}}`;
const runtimeHealthJson = String.raw`{"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"https://adaptive.invalid/server-sdk/draft/runtime-health.schema.json","oneOf":[{"$ref":"#/$defs/known"},{"$ref":"#/$defs/unknown"}],"$defs":{"known":{"type":"object","additionalProperties":false,"required":["status","protocol","installationState","generation","runtimeVersion"],"properties":{"status":{"type":"string","const":"ok"},"protocol":{"$ref":"common.schema.json#/$defs/protocolMajor"},"installationState":{"type":"string","const":"known"},"generation":{"$ref":"common.schema.json#/$defs/safeUint"},"runtimeVersion":{"$ref":"common.schema.json#/$defs/semver"}}},"unknown":{"type":"object","additionalProperties":false,"required":["status","protocol","installationState","runtimeVersion"],"properties":{"status":{"type":"string","const":"ok"},"protocol":{"$ref":"common.schema.json#/$defs/protocolMajor"},"installationState":{"type":"string","const":"unknown"},"runtimeVersion":{"$ref":"common.schema.json#/$defs/semver"}}}}}`;

type SchemaObject = { readonly $id: string; readonly [keyword: string]: unknown };

function parseSchema(text: string): SchemaObject {
  const schema: SchemaObject = JSON.parse(text);
  return schema;
}

/** main's common schema plus the `panelId` and `diagnosticId` definitions P1-P adds. */
function draftCommon(): SchemaObject {
  const common = SCHEMAS.find((schema) => schema.$id === `${SCHEMA_BASE_URI}common.schema.json`);
  const defs: unknown = common?.['$defs'];
  return {
    ...common,
    $id: `${DRAFT_BASE}common.schema.json`,
    $defs: {
      ...(typeof defs === 'object' && defs !== null ? defs : {}),
      diagnosticId: { type: 'string', pattern: '^[0-9a-f]{32}$' },
      panelId: { type: 'string', maxLength: 64, pattern: '^[a-z][a-z0-9]*(-[a-z0-9]+)*$' },
    },
  };
}

const browserSlotRequestSchema: SchemaObject = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: DRAFT_SCHEMA_IDS.browserSlotRequest,
  type: 'object',
  additionalProperties: false,
  required: ['slot', 'slotContext'],
  properties: {
    slot: { $ref: 'common.schema.json#/$defs/primitiveName' },
    slotContext: { type: 'object' },
  },
};

/** Every draft schema, for registration with a validator. */
export const DRAFT_SCHEMAS: readonly SchemaObject[] = [
  draftCommon(),
  parseSchema(uiTreeJson),
  parseSchema(slotRequestJson),
  parseSchema(slotResolutionJson),
  parseSchema(slotResponseJson),
  parseSchema(runtimeHealthJson),
  browserSlotRequestSchema,
];
