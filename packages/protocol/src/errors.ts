/**
 * Pipeline stage at which a wire document was rejected. Identical to the Rust `Stage` names;
 * the shared fixtures assert both languages reject the same input at the same stage.
 *
 * - `limits`: raw bytes exceed the size or nesting-depth limit (checked before parsing)
 * - `parse`: not I-JSON (invalid UTF-8, syntax error, lone surrogate, non-finite number)
 * - `schema`: the parsed value does not satisfy the document's JSON Schema
 * - `semantic`: schema-valid but cross-references are inconsistent
 */
export type Stage = 'limits' | 'parse' | 'schema' | 'semantic';

/** A wire document was rejected. `message` is diagnostic only; match on `stage`. */
export class ProtocolError extends Error {
  readonly stage: Stage;

  constructor(stage: Stage, message: string) {
    super(`${stage}: ${message}`);
    this.name = 'ProtocolError';
    this.stage = stage;
  }
}
