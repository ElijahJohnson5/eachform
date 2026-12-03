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
  /** JSON Pointers of the rejected instances (schema stage), without their values. */
  readonly locations: readonly string[];

  constructor(stage: Stage, message: string, locations: readonly string[] = []) {
    super(`${stage}: ${message}`);
    this.name = 'ProtocolError';
    this.stage = stage;
    this.locations = locations;
  }

  /**
   * The same rejection without any value from the document (stage and instance paths only),
   * for documents that hold secrets such as private key files.
   */
  redacted(): ProtocolError {
    const detail =
      this.locations.length === 0
        ? 'details withheld (the document holds secrets)'
        : `invalid value at ${this.locations.join(', ')} (details withheld: the document holds secrets)`;
    return new ProtocolError(this.stage, detail, this.locations);
  }
}
