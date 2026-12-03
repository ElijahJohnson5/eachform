/**
 * Validation of the Phase 1 documents copied in `wire-draft.ts`, with the same four stages as
 * `@adaptive/protocol`: limits → parse → schema → semantic. The semantic checks mirror
 * `packages/protocol/src/semantic.ts` on `wp/p1p-protocol`. When those documents land in
 * `@adaptive/protocol`, replace `parseDraft`/`validateDraft` with `parseDocument`/`validateValue`
 * and keep only the `browser-slot-request` validator here.
 */

import { ProtocolError, SCHEMAS, canonicalBytes, checkLimits, parseJson } from '@adaptive/protocol';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AnySchemaObject, ValidateFunction } from 'ajv/dist/2020.js';

import { isJsonObject } from './json-data.ts';
import type { JsonObject } from './json-data.ts';
import {
  BROWSER_SLOT_REQUEST_LIMITS,
  DRAFT_SCHEMAS,
  DRAFT_SCHEMA_IDS,
  MAX_CONDITION_DEPTH,
  MAX_UI_TREE_BYTES,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_NODES,
  RUNTIME_HEALTH_LIMITS,
  SLOT_REQUEST_LIMITS,
  SLOT_RESOLUTION_LIMITS,
  SLOT_RESPONSE_LIMITS,
  UI_TREE_LIMITS,
} from './wire-draft.ts';
import type {
  BrowserSlotRequest,
  DraftLimits,
  RuntimeHealth,
  SlotRequest,
  SlotResolution,
  SlotResponse,
  UiTree,
} from './wire-draft.ts';

/** Draft document names (the same names P1-P registers in `protocol/documents.json`). */
export interface DraftDocumentTypes {
  'ui-tree': UiTree;
  'slot-request': SlotRequest;
  'slot-resolution': SlotResolution;
  'slot-response': SlotResponse;
  'runtime-health': RuntimeHealth;
  'browser-slot-request': BrowserSlotRequest;
}

export type DraftDocumentName = keyof DraftDocumentTypes;

const SPECS: Readonly<
  Record<DraftDocumentName, { readonly id: string; readonly limits: DraftLimits }>
> = {
  'ui-tree': { id: DRAFT_SCHEMA_IDS.uiTree, limits: UI_TREE_LIMITS },
  'slot-request': { id: DRAFT_SCHEMA_IDS.slotRequest, limits: SLOT_REQUEST_LIMITS },
  'slot-resolution': { id: DRAFT_SCHEMA_IDS.slotResolution, limits: SLOT_RESOLUTION_LIMITS },
  'slot-response': { id: DRAFT_SCHEMA_IDS.slotResponse, limits: SLOT_RESPONSE_LIMITS },
  'runtime-health': { id: DRAFT_SCHEMA_IDS.runtimeHealth, limits: RUNTIME_HEALTH_LIMITS },
  'browser-slot-request': {
    id: DRAFT_SCHEMA_IDS.browserSlotRequest,
    limits: BROWSER_SLOT_REQUEST_LIMITS,
  },
};

let ajv: Ajv2020 | undefined;
const validators = new Map<DraftDocumentName, ValidateFunction>();

function validator(name: DraftDocumentName): ValidateFunction {
  const cached = validators.get(name);
  if (cached) return cached;
  ajv ??= new Ajv2020({
    strict: true,
    allErrors: false,
    validateFormats: false,
    schemas: [...SCHEMAS, ...DRAFT_SCHEMAS].map((schema): AnySchemaObject => schema),
  });
  const validate = ajv.getSchema(SPECS[name].id);
  if (!validate) throw new ProtocolError('schema', `draft schema for ${name} is unavailable`);
  validators.set(name, validate);
  return validate;
}

// --- Semantic checks (mirror packages/protocol/src/semantic.ts on wp/p1p-protocol) -------------

function object(value: unknown, key: string): JsonObject {
  const member = isJsonObject(value) ? value[key] : undefined;
  if (!isJsonObject(member)) throw new Error(`missing object \`${key}\``);
  return member;
}

function list(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function checkExpression(expression: unknown, dataKeys: JsonObject): void {
  if (!isJsonObject(expression)) return;
  const path = expression['bind'];
  if (typeof path !== 'string') return;
  const [root, key] = path.split('.');
  if (root === 'data' && !(typeof key === 'string' && Object.hasOwn(dataKeys, key))) {
    throw new Error(`binding \`${path}\` names undeclared data key \`${String(key)}\``);
  }
}

function checkCondition(condition: unknown, depth: number, dataKeys: JsonObject): void {
  if (depth > MAX_CONDITION_DEPTH)
    throw new Error(`condition nesting exceeds ${MAX_CONDITION_DEPTH}`);
  if (!isJsonObject(condition)) return;
  for (const [operator, operand] of Object.entries(condition)) {
    if (operator === 'not') {
      checkCondition(operand, depth + 1, dataKeys);
    } else if (operator === 'all' || operator === 'any') {
      for (const item of list(operand)) checkCondition(item, depth + 1, dataKeys);
    } else if (operator === 'truthy') {
      checkExpression(operand, dataKeys);
    } else {
      for (const item of list(operand)) checkExpression(item, dataKeys);
    }
  }
}

/** Node count, node depth, condition depth, and every `data.<key>` binding is declared. */
function checkUiTree(tree: unknown): void {
  const dataKeys = object(tree, 'data');
  let count = 0;
  const visit = (node: unknown, depth: number): void => {
    count += 1;
    if (count > MAX_UI_TREE_NODES) throw new Error(`more than ${MAX_UI_TREE_NODES} nodes`);
    if (depth > MAX_UI_TREE_DEPTH) throw new Error(`node depth exceeds ${MAX_UI_TREE_DEPTH}`);
    if (!isJsonObject(node)) return;
    checkExpression(node['value'], dataKeys);
    for (const item of list(node['items'])) {
      if (isJsonObject(item)) checkExpression(item['value'], dataKeys);
    }
    if (node['type'] === 'when') checkCondition(node['test'], 1, dataKeys);
    for (const child of list(node['children'])) visit(child, depth + 1);
    for (const field of ['then', 'else']) {
      if (Object.hasOwn(node, field)) visit(node[field], depth + 1);
    }
  };
  visit(isJsonObject(tree) ? tree['root'] : undefined, 1);
}

/**
 * Panels of a slot resolution or response: unique (feature, panelId), valid trees of at most
 * 16 KiB canonical, and `data` keys equal to the tree's data keys (with the same resource names,
 * for a resolution).
 */
function checkPanels(document: unknown, resources: boolean): void {
  const seen = new Set<string>();
  for (const [index, panel] of list(
    isJsonObject(document) ? document['panels'] : undefined,
  ).entries()) {
    if (!isJsonObject(panel)) continue;
    const id = JSON.stringify([panel['feature'], panel['panelId']]);
    if (seen.has(id)) throw new Error(`panels[${index}]: duplicate panel ${id}`);
    seen.add(id);
    const tree = panel['tree'];
    try {
      checkUiTree(tree);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`panels[${index}].tree: ${detail}`, { cause: error });
    }
    if (canonicalBytes(tree).length > MAX_UI_TREE_BYTES) {
      throw new Error(`panels[${index}].tree is larger than ${MAX_UI_TREE_BYTES} bytes`);
    }
    const declared = object(tree, 'data');
    const data = object(panel, 'data');
    const declaredKeys = Object.keys(declared).toSorted();
    if (declaredKeys.join('\n') !== Object.keys(data).toSorted().join('\n')) {
      throw new Error(`panels[${index}].data keys differ from the tree's data keys`);
    }
    if (!resources) continue;
    for (const key of declaredKeys) {
      const template = declared[key];
      const request = data[key];
      const expected = isJsonObject(template) ? template['resource'] : undefined;
      if (!isJsonObject(request) || request['resource'] !== expected) {
        throw new Error(
          `panels[${index}].data.${key} is not a call to ${JSON.stringify(expected)}`,
        );
      }
    }
  }
}

function checkSemantics(name: DraftDocumentName, value: unknown): void {
  try {
    if (name === 'ui-tree') checkUiTree(value);
    else if (name === 'slot-resolution') checkPanels(value, true);
    else if (name === 'slot-response') checkPanels(value, false);
  } catch (error) {
    throw new ProtocolError('semantic', error instanceof Error ? error.message : String(error));
  }
}

/**
 * Schema and semantic validation of an already-parsed draft document.
 *
 * @throws {ProtocolError} stage `schema` or `semantic`
 */
export function validateDraft<N extends DraftDocumentName>(
  name: N,
  value: unknown,
): asserts value is DraftDocumentTypes[N] {
  const validate = validator(name);
  if (!validate(value)) {
    const errors = (validate.errors ?? [])
      .slice(0, 5)
      .map((error) => `${error.instancePath || '/'}: ${error.message ?? error.keyword}`);
    throw new ProtocolError('schema', errors.join('; ') || 'invalid');
  }
  checkSemantics(name, value);
}

/** Compiles the slot route's validators ahead of the first request (Ajv compiles lazily). */
export function warmUpSlotValidators(): void {
  for (const name of [
    'browser-slot-request',
    'slot-request',
    'slot-resolution',
    'slot-response',
  ] as const) {
    validator(name);
  }
}

/**
 * limits → parse → schema → semantic on raw bytes of a draft document.
 *
 * @throws {ProtocolError}
 */
export function parseDraft<N extends DraftDocumentName>(
  name: N,
  bytes: Uint8Array,
  limits: DraftLimits = SPECS[name].limits,
): DraftDocumentTypes[N] {
  checkLimits(bytes, limits);
  const value = parseJson(bytes);
  validateDraft(name, value);
  return value;
}
