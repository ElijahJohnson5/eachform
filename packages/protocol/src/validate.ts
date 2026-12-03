import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AnySchemaObject, ValidateFunction } from 'ajv/dist/2020.js';

import { ProtocolError } from './errors.ts';
import { DOCUMENTS, SCHEMAS } from './generated/schemas.ts';
import type { DocumentName } from './generated/schemas.ts';

const MAX_REPORTED_ERRORS = 5;

let ajv: Ajv2020 | undefined;
const validators = new Map<DocumentName, ValidateFunction>();

function validator(name: DocumentName): ValidateFunction {
  const cached = validators.get(name);
  if (cached) return cached;
  // strict: reject unknown keywords and ambiguous schemas. validateFormats: false because
  // `format` is an annotation in 2020-12 (and in the Rust validator). Patterns use the `u` flag.
  ajv ??= new Ajv2020({
    strict: true,
    allErrors: false,
    validateFormats: false,
    schemas: SCHEMAS.map((schema): AnySchemaObject => schema),
  });
  const validate = ajv.getSchema(DOCUMENTS[name].schemaId);
  if (!validate) {
    throw new ProtocolError('schema', `protocol schema for ${name} is unavailable`);
  }
  validators.set(name, validate);
  return validate;
}

/**
 * Validates an already-parsed value against the JSON Schema of `name` (no semantic checks).
 *
 * @throws {ProtocolError} stage `schema`
 */
export function validateSchema(name: DocumentName, value: unknown): void {
  const validate = validator(name);
  if (validate(value)) return;
  const reported = (validate.errors ?? []).slice(0, MAX_REPORTED_ERRORS);
  const errors = reported.map(
    (error) => `${error.instancePath || '/'}: ${error.message ?? error.keyword}`,
  );
  const locations = [...new Set(reported.map((error) => error.instancePath || '/'))];
  throw new ProtocolError('schema', errors.join('; ') || 'invalid', locations);
}
