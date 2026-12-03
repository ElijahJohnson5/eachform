/**
 * **Phase 2 draft wire contracts**, as this package uses them until P2-P makes them canonical in
 * `protocol/` (docs/plans/phase2-shared-contracts.md §1–§6). Everything the SDK assumes about the
 * draft lives in this one file, so the merge with the canonical documents is a swap:
 *
 * - the types below become `@adaptive/protocol` generated types;
 * - `parseDraftSlotResolution` becomes `parseDocument('slot-resolution', …)`,
 *   `validateDraftSlotResponse` becomes `validateValue('slot-response', …)` and
 *   `parseSubmitRequest` the canonical submit document (if P2-P registers one);
 * - {@link StorageAdapter} becomes P2-S's adapter interface (`src/storage/**`).
 *
 * The schemas are the protocol's Phase 1 `ui-tree`, `slot-resolution` and `slot-response`
 * schemas, cloned and extended (same `$id`s, so every reference resolves as in the protocol), in
 * a private validator. Choices the draft leaves open, made here and flagged for P2-P/P2-U:
 *
 * 1. A **record source** in a resolved panel is `{ record: { collection, id } }`: the runtime
 *    substitutes the `id` binding like a resource input (`null` when the slot value is missing).
 * 2. A resolved panel carries `collections`: the feature's storage declaration (§1) for the
 *    collections it uses, so the SDK can validate records without its own copy of the bundle.
 *    The runtime is authenticated (response MAC), and records are tenant- and feature-scoped
 *    and non-authoritative (spec §12), so a lying runtime can only weaken validation of that
 *    feature's own data.
 * 3. A **button** has an `id` (kebab-case, unique in the tree together with form ids), so the
 *    submit route can name the trigger: `{ …, buttonId }` instead of `formId`.
 * 4. In the slot response a record source binds as the **record body** (or `null`), and each
 *    panel lists `forms: { [formId]: { expectedVersion } }` for forms that save a record: the
 *    version the browser sends back as `expectedVersion` (`null`: the record does not exist).
 * 5. `expectedVersion` in the submit body is an integer ≥ 1 or `null` (create), required with
 *    `saveRecord` and absent otherwise.
 */

import {
  ProtocolError,
  SCHEMAS,
  SCHEMA_BASE_URI,
  canonicalBytes,
  checkLimits,
  parseJson,
} from '@adaptive/protocol';
import type { Limits } from '@adaptive/protocol';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AnySchemaObject, ValidateFunction } from 'ajv/dist/2020.js';

import type { JsonObject, JsonValue } from './json-data.ts';

// --- Limits (§6) --------------------------------------------------------------------------------

export const DRAFT_LIMITS = {
  /** Default largest record body (canonical bytes); a collection may raise it. */
  defaultMaxRecordBytes: 8192,
  /** Largest `maxRecordBytes` a collection may declare. */
  maxRecordBytes: 65_536,
  submitBodyBytes: 16_384,
  formsPerTree: 4,
  fieldsPerForm: 32,
  recordSourcesPerTree: 4,
  listItems: 100,
  collectionsPerFeature: 16,
  indexesPerCollection: 4,
} as const;

/** Same as the protocol's Phase 1 tree limits. */
const MAX_UI_TREE_NODES = 200;
const MAX_UI_TREE_DEPTH = 12;
const MAX_CONDITION_DEPTH = 4;
const MAX_UI_TREE_BYTES = 16 * 1024;

export const FIELD_NAME: RegExp = /^[a-z][a-zA-Z0-9]{0,31}$/;
export const COLLECTION_NAME: RegExp = /^[a-z][a-zA-Z0-9]{0,31}$/;
export const RECORD_ID: RegExp = /^[A-Za-z0-9_-]{1,64}$/;
export const IDEMPOTENCY_KEY: RegExp = /^[0-9a-f]{32}$/;

// --- Storage adapter (§2) -----------------------------------------------------------------------

/**
 * The storage adapter contract (draft §2, ADR-0011): an opaque, versioned key-value store that
 * knows nothing about tenants or schemas. Keys are built only by the SDK.
 */
export interface StorageAdapter {
  get(key: string): Promise<{ value: Uint8Array; version: number } | null>;
  /** Atomic: every op applies or none. `expectedVersion: null` = must not exist. */
  commit(
    ops: Array<{ key: string; value: Uint8Array | null; expectedVersion: number | null }>,
  ): Promise<{ ok: true; versions: number[] } | { ok: false; conflictIndex: number }>;
  scan(
    prefix: string,
    opts: { after?: string; limit: number },
  ): Promise<{ items: Array<{ key: string; value: Uint8Array; version: number }>; next?: string }>;
}

// --- Feature storage declaration (§1) -----------------------------------------------------------

/** One collection of a feature's storage declaration. */
export interface CollectionDeclaration {
  readonly version: number;
  /** JSON Schema 2020-12 of the record body: `type: object`, `additionalProperties: false`. */
  readonly record: JsonObject;
  readonly indexes?: readonly string[];
  readonly maxRecordBytes?: number;
  readonly maxRecordsPerTenant?: number;
}

// --- UI tree additions (§3) ---------------------------------------------------------------------

/** `{ bind: 'slot.x' | 'data.x.y' | 'item.x' | 'form.x' }` or a literal. */
export type DraftExpression = string | number | boolean | null | { readonly bind: string };

export interface ResourceSourceTemplate {
  readonly resource: string;
  readonly input: Readonly<Record<string, DraftExpression>>;
}

export interface RecordSourceTemplate {
  readonly record: { readonly collection: string; readonly id: DraftExpression };
}

export type DataSourceTemplate = ResourceSourceTemplate | RecordSourceTemplate;

export interface FormSubmit {
  readonly saveRecord?: { readonly collection: string; readonly id: DraftExpression };
  readonly thenAction?: {
    readonly name: string;
    readonly input: Readonly<Record<string, DraftExpression>>;
  };
}

export interface FormNode {
  readonly type: 'form';
  readonly id: string;
  readonly submit: FormSubmit;
  readonly children: readonly DraftUiNode[];
  readonly submitLabel?: string;
}

export interface CheckboxNode {
  readonly type: 'checkbox';
  readonly name: string;
  readonly label: string;
  readonly value?: DraftExpression;
}

export interface InputNode {
  readonly type: 'input';
  readonly name: string;
  readonly label: string;
  readonly inputType: 'text' | 'number';
  readonly maxLength?: number;
  readonly min?: number;
  readonly max?: number;
  readonly value?: DraftExpression;
}

export interface SelectNode {
  readonly type: 'select';
  readonly name: string;
  readonly label: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly value?: DraftExpression;
}

export interface ListNode {
  readonly type: 'list';
  readonly items: { readonly bind: string };
  readonly item: DraftUiNode;
}

export interface ButtonNode {
  readonly type: 'button';
  readonly id: string;
  readonly label: string;
  readonly action: string;
  readonly input: Readonly<Record<string, DraftExpression>>;
  readonly confirm?: string;
}

export type FieldNode = CheckboxNode | InputNode | SelectNode;

/** A Phase 1 node (`stack`, `text`, `badge`, `alert`, `keyValue`, `when`), loosely typed. */
export interface Phase1Node {
  readonly type: 'stack' | 'text' | 'badge' | 'alert' | 'keyValue' | 'when';
  readonly [member: string]: unknown;
}

export type DraftUiNode =
  | Phase1Node
  | FormNode
  | CheckboxNode
  | InputNode
  | SelectNode
  | ListNode
  | ButtonNode;

export interface DraftUiTree {
  readonly protocol: 1;
  readonly data: Readonly<Record<string, DataSourceTemplate>>;
  readonly root: DraftUiNode;
}

// --- Slot resolution and response ---------------------------------------------------------------

export interface ResourceDataRequest {
  readonly resource: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/** A record source with its id substituted by the runtime (`null`: the slot value is missing). */
export interface RecordDataRequest {
  readonly record: { readonly collection: string; readonly id: string | null };
}

export type DraftDataRequest = ResourceDataRequest | RecordDataRequest;

export interface DraftResolvedPanel {
  readonly feature: string;
  readonly panelId: string;
  readonly tree: DraftUiTree;
  readonly data: Readonly<Record<string, DraftDataRequest>>;
  /** The feature's declarations of the collections this panel uses (choice 2 above). */
  readonly collections?: Readonly<Record<string, CollectionDeclaration>>;
}

export interface DraftSlotResolution {
  readonly generation: number;
  readonly traceId: string;
  readonly panels: readonly DraftResolvedPanel[];
}

/** Per form that saves a record: the version to send back as `expectedVersion`. */
export interface FormState {
  readonly expectedVersion: number | null;
}

export interface DraftSlotPanel {
  readonly feature: string;
  readonly panelId: string;
  readonly diagnosticId: string;
  readonly tree: DraftUiTree;
  /** Resource output, or a record body (`null` when the record does not exist). */
  readonly data: Readonly<Record<string, JsonObject | null>>;
  readonly forms?: Readonly<Record<string, FormState>>;
}

export interface DraftSlotResponse {
  readonly panels: readonly DraftSlotPanel[];
}

// --- Submit (§4) --------------------------------------------------------------------------------

/** The browser's submit body (draft §4, plus `buttonId` for button triggers). */
export interface SubmitRequest {
  readonly slot: string;
  readonly slotContext: Readonly<Record<string, unknown>>;
  readonly feature: string;
  readonly panelId: string;
  /** Exactly one of `formId` and `buttonId`. */
  readonly formId?: string;
  readonly buttonId?: string;
  /** Form values by field name (forms only). */
  readonly values?: Readonly<Record<string, JsonValue>>;
  /** Version of the record the user edited; `null` creates it (forms with `saveRecord` only). */
  readonly expectedVersion?: number | null;
  /** 32 lowercase hex, generated per submit attempt; replays of one attempt reuse it. */
  readonly idempotencyKey: string;
}

/** 200 answer of the submit route. `panel` is `null` when the panel no longer renders. */
export interface SubmitResponse {
  readonly panel: DraftSlotPanel | null;
}

export const SUBMIT_REQUEST_LIMITS: Limits = {
  maxBytes: DRAFT_LIMITS.submitBodyBytes,
  maxDepth: 16,
};

// --- Draft schemas ------------------------------------------------------------------------------

const UI_TREE_ID = `${SCHEMA_BASE_URI}ui-tree.schema.json`;
const SLOT_RESOLUTION_ID = `${SCHEMA_BASE_URI}slot-resolution.schema.json`;
const SLOT_RESPONSE_ID = `${SCHEMA_BASE_URI}slot-response.schema.json`;
const SUBMIT_REQUEST_ID = 'https://adaptive.invalid/server-sdk/draft/submit-request.schema.json';

type MutableSchema = Record<string, unknown>;

function isSchema(value: unknown): value is MutableSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The object member `key` of a schema (created if missing), for patching in place. */
function member(schema: MutableSchema, key: string): MutableSchema {
  const value = schema[key];
  if (isSchema(value)) return value;
  const created: MutableSchema = {};
  schema[key] = created;
  return created;
}

function cloneSchema(id: string): MutableSchema & { $defs: Record<string, MutableSchema> } {
  const schema = SCHEMAS.find((candidate) => candidate.$id === id);
  if (!schema) throw new Error(`protocol schema ${id} is missing`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- protocol schemas have $defs
  return structuredClone(schema) as unknown as MutableSchema & {
    $defs: Record<string, MutableSchema>;
  };
}

const COMMON = 'common.schema.json#/$defs';
const message = { $ref: `${COMMON}/message` };
const kebabId = { $ref: `${COMMON}/panelId` };
const strictObject = (required: string[], properties: Record<string, unknown>) => ({
  type: 'object',
  additionalProperties: false,
  required,
  properties,
});
const inputMap = (valueRef: string) => ({
  type: 'object',
  maxProperties: 32,
  propertyNames: { $ref: '#/$defs/inputField' },
  additionalProperties: { $ref: valueRef },
});

function draftUiTreeSchema(): MutableSchema {
  const ui = cloneSchema(UI_TREE_ID);
  const defs = ui.$defs;
  const segment = String.raw`(\.[A-Za-z][A-Za-z0-9]*)`;
  defs['fieldName'] = { type: 'string', pattern: FIELD_NAME.source };
  defs['collectionName'] = { type: 'string', pattern: COLLECTION_NAME.source };
  defs['recordId'] = { type: 'string', pattern: RECORD_ID.source };
  defs['resourceDataTemplate'] = defs['dataRequestTemplate'] ?? {};
  defs['recordDataTemplate'] = strictObject(['record'], {
    record: strictObject(['collection', 'id'], {
      collection: { $ref: '#/$defs/collectionName' },
      id: { $ref: '#/$defs/inputValue' },
    }),
  });
  defs['dataRequestTemplate'] = {
    oneOf: [{ $ref: '#/$defs/resourceDataTemplate' }, { $ref: '#/$defs/recordDataTemplate' }],
  };
  // Display bindings may also read `item.*` inside a list (checked semantically).
  defs['binding'] = strictObject(['bind'], {
    bind: {
      type: 'string',
      maxLength: 256,
      pattern: `^((data|slot)${segment}{1,6}|item${segment}{0,6})$`,
    },
  });
  defs['dataOrSlotBinding'] = strictObject(['bind'], {
    bind: { type: 'string', maxLength: 256, pattern: `^(data|slot)${segment}{1,6}$` },
  });
  defs['formBinding'] = strictObject(['bind'], {
    bind: { type: 'string', pattern: String.raw`^form\.[a-z][a-zA-Z0-9]{0,31}$` },
  });
  defs['buttonInputValue'] = {
    anyOf: [{ $ref: '#/$defs/literal' }, { $ref: '#/$defs/dataOrSlotBinding' }],
  };
  defs['actionInputValue'] = {
    anyOf: [
      { $ref: '#/$defs/literal' },
      { $ref: '#/$defs/slotBinding' },
      { $ref: '#/$defs/formBinding' },
    ],
  };
  defs['formSubmit'] = {
    type: 'object',
    additionalProperties: false,
    minProperties: 1,
    properties: {
      saveRecord: strictObject(['collection', 'id'], {
        collection: { $ref: '#/$defs/collectionName' },
        id: { $ref: '#/$defs/inputValue' },
      }),
      thenAction: strictObject(['name', 'input'], {
        name: { $ref: `${COMMON}/primitiveName` },
        input: inputMap('#/$defs/actionInputValue'),
      }),
    },
  };
  const children = { type: 'array', maxItems: 50, items: { $ref: '#/$defs/node' } };
  defs['formNode'] = {
    ...strictObject(['type', 'id', 'submit', 'children'], {
      type: { type: 'string', const: 'form' },
      id: kebabId,
      submit: { $ref: '#/$defs/formSubmit' },
      children,
      submitLabel: message,
    }),
  };
  defs['checkboxNode'] = strictObject(['type', 'name', 'label'], {
    type: { type: 'string', const: 'checkbox' },
    name: { $ref: '#/$defs/fieldName' },
    label: message,
    value: { $ref: '#/$defs/expression' },
  });
  defs['inputNode'] = strictObject(['type', 'name', 'label', 'inputType'], {
    type: { type: 'string', const: 'input' },
    name: { $ref: '#/$defs/fieldName' },
    label: message,
    inputType: { type: 'string', enum: ['text', 'number'] },
    maxLength: { type: 'integer', minimum: 1, maximum: 500 },
    min: { type: 'number' },
    max: { type: 'number' },
    value: { $ref: '#/$defs/expression' },
  });
  defs['selectNode'] = strictObject(['type', 'name', 'label', 'options'], {
    type: { type: 'string', const: 'select' },
    name: { $ref: '#/$defs/fieldName' },
    label: message,
    options: {
      type: 'array',
      minItems: 1,
      maxItems: 32,
      items: strictObject(['value', 'label'], {
        value: { type: 'string', maxLength: 128, pattern: '^[^\\u0000-\\u001F\\u007F]*$' },
        label: message,
      }),
    },
    value: { $ref: '#/$defs/expression' },
  });
  defs['listNode'] = strictObject(['type', 'items', 'item'], {
    type: { type: 'string', const: 'list' },
    items: { $ref: '#/$defs/binding' },
    item: { $ref: '#/$defs/node' },
  });
  defs['buttonNode'] = strictObject(['type', 'id', 'label', 'action', 'input'], {
    type: { type: 'string', const: 'button' },
    id: kebabId,
    label: message,
    action: { $ref: `${COMMON}/primitiveName` },
    input: inputMap('#/$defs/buttonInputValue'),
    confirm: message,
  });
  const node = defs['node'] ?? {};
  const oneOf = Array.isArray(node['oneOf']) ? node['oneOf'] : [];
  node['oneOf'] = [
    ...oneOf,
    ...['formNode', 'checkboxNode', 'inputNode', 'selectNode', 'listNode', 'buttonNode'].map(
      (name) => ({ $ref: `#/$defs/${name}` }),
    ),
  ];
  return ui;
}

function draftSlotResolutionSchema(): MutableSchema {
  const resolution = cloneSchema(SLOT_RESOLUTION_ID);
  const defs = resolution.$defs;
  defs['resourceRequest'] = defs['dataRequest'] ?? {};
  defs['recordRequest'] = strictObject(['record'], {
    record: strictObject(['collection', 'id'], {
      collection: { $ref: 'ui-tree.schema.json#/$defs/collectionName' },
      id: { oneOf: [{ $ref: 'ui-tree.schema.json#/$defs/recordId' }, { type: 'null' }] },
    }),
  });
  defs['dataRequest'] = {
    oneOf: [{ $ref: '#/$defs/resourceRequest' }, { $ref: '#/$defs/recordRequest' }],
  };
  defs['collection'] = strictObject(['version', 'record'], {
    version: { type: 'integer', minimum: 1, maximum: 1_000_000 },
    record: { $ref: `${COMMON}/jsonSchemaDocument` },
    indexes: {
      type: 'array',
      maxItems: DRAFT_LIMITS.indexesPerCollection,
      uniqueItems: true,
      items: { $ref: 'ui-tree.schema.json#/$defs/fieldName' },
    },
    maxRecordBytes: { type: 'integer', minimum: 1, maximum: DRAFT_LIMITS.maxRecordBytes },
    maxRecordsPerTenant: { type: 'integer', minimum: 1, maximum: 10_000_000 },
  });
  const properties = member(member(defs, 'panel'), 'properties');
  properties['collections'] = {
    type: 'object',
    maxProperties: DRAFT_LIMITS.collectionsPerFeature,
    propertyNames: { $ref: 'ui-tree.schema.json#/$defs/collectionName' },
    additionalProperties: { $ref: '#/$defs/collection' },
  };
  return resolution;
}

function draftSlotResponseSchema(): MutableSchema {
  const response = cloneSchema(SLOT_RESPONSE_ID);
  const properties = member(member(response.$defs, 'panel'), 'properties');
  member(properties, 'data')['additionalProperties'] = {
    oneOf: [{ $ref: '#/$defs/resourceOutput' }, { type: 'null' }],
  };
  properties['forms'] = {
    type: 'object',
    maxProperties: DRAFT_LIMITS.formsPerTree,
    propertyNames: { $ref: `${COMMON}/panelId` },
    additionalProperties: strictObject(['expectedVersion'], {
      expectedVersion: {
        oneOf: [{ type: 'integer', minimum: 1, maximum: 9_007_199_254_740_991 }, { type: 'null' }],
      },
    }),
  };
  return response;
}

const SUBMIT_REQUEST_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: SUBMIT_REQUEST_ID,
  type: 'object',
  additionalProperties: false,
  required: ['slot', 'slotContext', 'feature', 'panelId', 'idempotencyKey'],
  properties: {
    slot: { $ref: `${SCHEMA_BASE_URI}common.schema.json#/$defs/primitiveName` },
    slotContext: { type: 'object' },
    feature: { $ref: `${SCHEMA_BASE_URI}common.schema.json#/$defs/featureId` },
    panelId: { $ref: `${SCHEMA_BASE_URI}common.schema.json#/$defs/panelId` },
    formId: { $ref: `${SCHEMA_BASE_URI}common.schema.json#/$defs/panelId` },
    buttonId: { $ref: `${SCHEMA_BASE_URI}common.schema.json#/$defs/panelId` },
    values: {
      type: 'object',
      maxProperties: DRAFT_LIMITS.fieldsPerForm,
      propertyNames: { type: 'string', pattern: FIELD_NAME.source },
    },
    expectedVersion: {
      oneOf: [{ type: 'integer', minimum: 1, maximum: 9_007_199_254_740_991 }, { type: 'null' }],
    },
    idempotencyKey: { type: 'string', pattern: IDEMPOTENCY_KEY.source },
  },
} as const;

const MAX_REPORTED_ERRORS = 5;

let draftAjv: Ajv2020 | undefined;
const validators = new Map<string, ValidateFunction>();

function validator(id: string): ValidateFunction {
  const cached = validators.get(id);
  if (cached) return cached;
  // Same settings as @adaptive/protocol's validator; the three extended schemas replace the
  // protocol's own under the same `$id`s.
  draftAjv ??= new Ajv2020({
    strict: true,
    allErrors: false,
    validateFormats: false,
    schemas: [
      ...SCHEMAS.filter(
        (schema) => ![UI_TREE_ID, SLOT_RESOLUTION_ID, SLOT_RESPONSE_ID].includes(schema.$id),
      ).map((schema): AnySchemaObject => schema),
      draftUiTreeSchema(),
      draftSlotResolutionSchema(),
      draftSlotResponseSchema(),
      SUBMIT_REQUEST_SCHEMA,
    ],
  });
  const validate = draftAjv.getSchema(id);
  if (!validate) throw new ProtocolError('schema', `draft schema ${id} is unavailable`);
  validators.set(id, validate);
  return validate;
}

function validateWith(id: string, value: unknown): void {
  const validate = validator(id);
  if (validate(value)) return;
  const errors = (validate.errors ?? [])
    .slice(0, MAX_REPORTED_ERRORS)
    .map((error) => `${error.instancePath || '/'}: ${error.message ?? error.keyword}`);
  throw new ProtocolError('schema', errors.join('; ') || 'invalid');
}

// --- Semantic checks ----------------------------------------------------------------------------

type Loose = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Loose {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function semantic(message_: string): never {
  throw new ProtocolError('semantic', message_);
}

function bindOf(expression: unknown): string | undefined {
  return isObject(expression) && typeof expression['bind'] === 'string'
    ? expression['bind']
    : undefined;
}

/** Child nodes of a node, in document order. */
export function childNodes(node: Loose): unknown[] {
  const result: unknown[] = [];
  const children = node['children'];
  if (Array.isArray(children)) result.push(...(children as unknown[]));
  for (const field of ['then', 'else', 'item']) {
    if (Object.hasOwn(node, field)) result.push(node[field]);
  }
  return result;
}

export const FIELD_TYPES: ReadonlySet<string> = new Set(['checkbox', 'input', 'select']);

/**
 * The extended `ui-tree` semantic checks: the Phase 1 rules (node count and depth, condition
 * depth, `data.<key>` names a declared key, canonical size) plus the draft's (§3, §6): form and
 * button ids unique, at most 4 forms and 4 record sources, fields only inside a form (≤ 32,
 * unique names), no form inside a form or a list, `item.*` only inside a list, `form.<name>` only
 * in `thenAction.input` and naming a field of that form.
 */
export function checkDraftUiTree(tree: unknown): void {
  if (!isObject(tree) || !isObject(tree['data'])) semantic('tree has no data');
  const dataKeys = tree['data'];
  const recordSources = Object.values(dataKeys).filter(
    (source) => isObject(source) && Object.hasOwn(source, 'record'),
  ).length;
  if (recordSources > DRAFT_LIMITS.recordSourcesPerTree) {
    semantic(`more than ${DRAFT_LIMITS.recordSourcesPerTree} record sources`);
  }
  const checkBind = (expression: unknown, inList: boolean): void => {
    const path = bindOf(expression);
    if (path === undefined) return;
    const [root, key] = path.split('.');
    if (root === 'data' && !(key !== undefined && Object.hasOwn(dataKeys, key))) {
      semantic(`binding \`${path}\` names undeclared data key \`${String(key)}\``);
    }
    if (root === 'item' && !inList) semantic(`binding \`${path}\` is outside a list`);
  };
  const checkCondition = (condition: unknown, depth: number, inList: boolean): void => {
    if (depth > MAX_CONDITION_DEPTH) semantic(`condition nesting exceeds ${MAX_CONDITION_DEPTH}`);
    if (!isObject(condition)) return;
    for (const [operator, operand] of Object.entries(condition)) {
      if (operator === 'not') checkCondition(operand, depth + 1, inList);
      else if (operator === 'all' || operator === 'any') {
        for (const item of Array.isArray(operand) ? (operand as unknown[]) : []) {
          checkCondition(item, depth + 1, inList);
        }
      } else if (operator === 'truthy') checkBind(operand, inList);
      else {
        for (const item of Array.isArray(operand) ? (operand as unknown[]) : []) {
          checkBind(item, inList);
        }
      }
    }
  };

  const ids = new Set<string>();
  let count = 0;
  let forms = 0;
  interface FormScope {
    readonly fields: Set<string>;
  }
  const visit = (
    node: unknown,
    depth: number,
    inList: boolean,
    form: FormScope | undefined,
  ): void => {
    count += 1;
    if (count > MAX_UI_TREE_NODES) semantic(`more than ${MAX_UI_TREE_NODES} nodes`);
    if (depth > MAX_UI_TREE_DEPTH) semantic(`node depth exceeds ${MAX_UI_TREE_DEPTH}`);
    if (!isObject(node)) return;
    const type = node['type'];
    checkBind(node['value'], inList);
    const items = node['items'];
    if (type === 'list') checkBind(items, inList);
    for (const item of Array.isArray(items) ? (items as unknown[]) : []) {
      if (isObject(item)) checkBind(item['value'], inList);
    }
    if (type === 'when') checkCondition(node['test'], 1, inList);
    let scope = form;
    if (type === 'form' || type === 'button') {
      const id = String(node['id']);
      if (ids.has(id)) semantic(`duplicate form or button id \`${id}\``);
      ids.add(id);
    }
    if (type === 'button') {
      for (const value of Object.values(isObject(node['input']) ? node['input'] : {})) {
        checkBind(value, false);
      }
    }
    if (type === 'form') {
      if (form) semantic(`form \`${String(node['id'])}\` is inside another form`);
      if (inList) semantic(`form \`${String(node['id'])}\` is inside a list`);
      forms += 1;
      if (forms > DRAFT_LIMITS.formsPerTree)
        semantic(`more than ${DRAFT_LIMITS.formsPerTree} forms`);
      scope = { fields: new Set() };
    }
    if (FIELD_TYPES.has(String(type))) {
      if (!form) semantic(`field \`${String(node['name'])}\` is outside a form`);
      const name = String(node['name']);
      if (form.fields.has(name)) semantic(`duplicate field \`${name}\` in a form`);
      form.fields.add(name);
      if (form.fields.size > DRAFT_LIMITS.fieldsPerForm) {
        semantic(`more than ${DRAFT_LIMITS.fieldsPerForm} fields in a form`);
      }
    }
    for (const child of childNodes(node)) {
      visit(child, depth + 1, inList || type === 'list', scope);
    }
    if (type === 'form' && scope) {
      const submit = isObject(node['submit']) ? node['submit'] : {};
      const thenAction = isObject(submit['thenAction']) ? submit['thenAction'] : {};
      for (const value of Object.values(isObject(thenAction['input']) ? thenAction['input'] : {})) {
        const path = bindOf(value);
        if (path?.startsWith('form.') && !scope.fields.has(path.slice('form.'.length))) {
          semantic(`binding \`${path}\` names no field of form \`${String(node['id'])}\``);
        }
      }
    }
  };
  visit(tree['root'], 1, false, undefined);
  if (canonicalBytes(tree).length > MAX_UI_TREE_BYTES) {
    semantic(`tree is larger than ${MAX_UI_TREE_BYTES} bytes`);
  }
}

function isRecordSource(value: unknown): value is { record: Loose } {
  return isObject(value) && isObject(value['record']);
}

function checkPanels(document: unknown, resolution: boolean): void {
  const panels = isObject(document) ? document['panels'] : undefined;
  const seen = new Set<string>();
  for (const [index, panel] of (Array.isArray(panels) ? (panels as unknown[]) : []).entries()) {
    if (!isObject(panel)) continue;
    const id = `${String(panel['feature'])}/${String(panel['panelId'])}`;
    if (seen.has(id)) semantic(`panels[${index}]: duplicate panel ${id}`);
    seen.add(id);
    const tree = panel['tree'];
    try {
      checkDraftUiTree(tree);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      semantic(`panels[${index}].tree: ${detail}`);
    }
    const declared = isObject(tree) && isObject(tree['data']) ? tree['data'] : {};
    const data = isObject(panel['data']) ? panel['data'] : {};
    const declaredKeys = Object.keys(declared).toSorted();
    if (declaredKeys.join('\n') !== Object.keys(data).toSorted().join('\n')) {
      semantic(`panels[${index}].data keys differ from the tree's data keys`);
    }
    if (!resolution) continue;
    for (const key of declaredKeys) {
      const template = declared[key];
      const request = data[key];
      if (isRecordSource(template)) {
        if (
          !isRecordSource(request) ||
          request.record['collection'] !== template.record['collection']
        ) {
          semantic(`panels[${index}].data.${key} is not a read of the tree's collection`);
        }
      } else {
        const expected = isObject(template) ? template['resource'] : undefined;
        if (!isObject(request) || request['resource'] !== expected) {
          semantic(`panels[${index}].data.${key} is not a call to ${String(expected)}`);
        }
      }
    }
  }
}

// --- Entry points -------------------------------------------------------------------------------

/** Pre-parse limits of `slot-resolution` (as in the protocol registry). */
const SLOT_RESOLUTION_LIMITS: Limits = { maxBytes: 512 * 1024, maxDepth: 64 };

/**
 * limits → parse → schema → semantic for a `slot-resolution` with the Phase 2 draft additions.
 * Accepts every valid Phase 1 resolution unchanged.
 *
 * @throws {ProtocolError}
 */
export function parseDraftSlotResolution(bytes: Uint8Array): DraftSlotResolution {
  checkLimits(bytes, SLOT_RESOLUTION_LIMITS);
  const value = parseJson(bytes);
  validateDraftSlotResolution(value);
  return value;
}

/** @throws {ProtocolError} stage `schema` or `semantic` */
export function validateDraftSlotResolution(value: unknown): asserts value is DraftSlotResolution {
  validateWith(SLOT_RESOLUTION_ID, value);
  checkPanels(value, true);
}

/** @throws {ProtocolError} stage `schema` or `semantic` */
export function validateDraftSlotResponse(value: unknown): asserts value is DraftSlotResponse {
  validateWith(SLOT_RESPONSE_ID, value);
  checkPanels(value, false);
}

/**
 * limits → parse → schema for the browser's submit body.
 *
 * @throws {ProtocolError}
 */
export function parseSubmitRequest(
  bytes: Uint8Array,
  maxBytes: number = SUBMIT_REQUEST_LIMITS.maxBytes,
): SubmitRequest {
  checkLimits(bytes, { ...SUBMIT_REQUEST_LIMITS, maxBytes });
  const value = parseJson(bytes);
  validateWith(SUBMIT_REQUEST_ID, value);
  // Exactly one trigger (Ajv's strictRequired rejects the `oneOf` spelling of this rule).
  if (isObject(value) && Object.hasOwn(value, 'formId') === Object.hasOwn(value, 'buttonId')) {
    throw new ProtocolError('schema', '/: exactly one of formId and buttonId is required');
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- schema-validated above
  return value as SubmitRequest;
}

/** Compiles the draft validators ahead of the first request (Ajv compiles lazily). */
export function warmUpDraftValidators(): void {
  for (const id of [SLOT_RESOLUTION_ID, SLOT_RESPONSE_ID, SUBMIT_REQUEST_ID]) validator(id);
}
