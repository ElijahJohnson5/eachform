/**
 * The body the browser posts to the same-origin slot route: `{ slot, slotContext }`.
 *
 * This is **not a protocol document**. It only travels from `@eachform/react` to this SDK's
 * route, so its schema and limits are this package's choice and are not registered in
 * `protocol/documents.json`. Every protocol document the route sends or returns (`slot-request`,
 * `slot-resolution`, `slot-response`) is validated by `@eachform/protocol` instead.
 *
 * The body goes through the same stages as a protocol document (limits → strict parse → schema),
 * using the protocol's limit check and I-JSON parser, and its `slot` reuses the protocol's
 * `primitiveName` definition, so a slot name accepted here is one `slot-request` accepts. The
 * slot context itself is checked afterwards against the registered slot's context schema.
 */

import {
  ProtocolError,
  SCHEMAS,
  SCHEMA_BASE_URI,
  checkLimits,
  parseJson,
} from '@eachform/protocol';
import type { Limits, PrimitiveName } from '@eachform/protocol';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AnySchemaObject, ValidateFunction } from 'ajv/dist/2020.js';

/** The browser's `{ slot, slotContext }` body. */
export interface BrowserSlotRequest {
  readonly slot: PrimitiveName;
  /** A hint, not a credential: validated against the slot's context schema before use. */
  readonly slotContext: Readonly<Record<string, unknown>>;
}

/**
 * Default pre-parse limits of the browser body (SDK choice). `maxBytes` is the route's default
 * `maxBodyBytes`; the host can change it per route, the depth limit is fixed.
 */
export const BROWSER_SLOT_REQUEST_LIMITS: Limits = { maxBytes: 16_384, maxDepth: 16 };

/** JSON Schema of the browser body. SDK-owned `$id`, outside the protocol's schema base. */
const BROWSER_SLOT_REQUEST_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://eachform.invalid/server-sdk/browser-slot-request.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['slot', 'slotContext'],
  properties: {
    slot: { $ref: `${SCHEMA_BASE_URI}common.schema.json#/$defs/primitiveName` },
    slotContext: { type: 'object' },
  },
} as const;

const MAX_REPORTED_ERRORS = 5;

let compiled: ValidateFunction | undefined;

function validator(): ValidateFunction {
  // Same Ajv settings as @eachform/protocol's validator. The protocol schemas are registered so
  // the `primitiveName` reference resolves to the canonical definition.
  compiled ??= new Ajv2020({
    strict: true,
    allErrors: false,
    validateFormats: false,
    schemas: SCHEMAS.map((schema): AnySchemaObject => schema),
  }).compile(BROWSER_SLOT_REQUEST_SCHEMA);
  return compiled;
}

/**
 * Schema validation of an already-parsed browser body.
 *
 * @throws {ProtocolError} stage `schema`
 */
export function validateBrowserSlotRequest(value: unknown): asserts value is BrowserSlotRequest {
  const validate = validator();
  if (validate(value)) return;
  const errors = (validate.errors ?? [])
    .slice(0, MAX_REPORTED_ERRORS)
    .map((error) => `${error.instancePath || '/'}: ${error.message ?? error.keyword}`);
  throw new ProtocolError('schema', errors.join('; ') || 'invalid');
}

/**
 * limits → parse → schema on the raw browser body.
 *
 * @throws {ProtocolError}
 */
export function parseBrowserSlotRequest(
  bytes: Uint8Array,
  maxBytes: number = BROWSER_SLOT_REQUEST_LIMITS.maxBytes,
): BrowserSlotRequest {
  checkLimits(bytes, { ...BROWSER_SLOT_REQUEST_LIMITS, maxBytes });
  const value = parseJson(bytes);
  validateBrowserSlotRequest(value);
  return value;
}
