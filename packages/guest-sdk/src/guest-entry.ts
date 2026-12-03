/**
 * Glue that runs inside the WASM guest. The build step generates an entry module that calls
 * `runGuard` from the exported `evaluate` function.
 *
 * Only the two Extism kernel calls below are used. Everything else the Extism JS PDK exposes
 * (`Var`, `Config`, `Http`/`fetch`, host functions) is denied by the Rust host anyway.
 */
import type { GuardDefinition, GuardEnvelope } from './guard.ts';
import { serializeGuardResult } from './result.ts';

/** Subset of the Extism JS PDK `Host` global that guard glue may touch. */
interface ExtismHost {
  inputString(): string;
  outputString(output: string): void;
}

declare const Host: ExtismHost;

/**
 * Shallow shape check. The host has already validated and re-serialized the envelope; this only
 * guards the glue against running a guard on something that is not an envelope at all.
 */
function isEnvelope<TInput>(value: unknown): value is GuardEnvelope<TInput> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'context' in value &&
    typeof value.context === 'object' &&
    value.context !== null &&
    'input' in value
  );
}

/** Reads the envelope, runs the guard and writes the serialized result. Throws on bad output. */
export function runGuard<TInput>(
  definition: GuardDefinition<TInput>,
  host: ExtismHost = Host,
): void {
  const envelope: unknown = JSON.parse(host.inputString());
  if (!isEnvelope<TInput>(envelope)) {
    throw new TypeError('guard input is not an envelope');
  }
  host.outputString(serializeGuardResult(definition.evaluate(envelope)));
}
