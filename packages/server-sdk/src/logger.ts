/**
 * Structured logging. Every event has a stable dotted name and flat fields: IDs (traceId,
 * diagnosticId), names (hook, slot, resource, feature), kinds, HTTP statuses and timings.
 * The SDK never logs secrets, signatures, request or response bodies, guard input, slot context
 * or resource data.
 */

/** Flat, non-sensitive log fields. */
export type LogFields = Readonly<Record<string, string | number | boolean | null | undefined>>;

/** A host logger. Each method receives an event name and fields. */
export interface AdaptiveLogger {
  debug?(event: string, fields: LogFields): void;
  info?(event: string, fields: LogFields): void;
  warn(event: string, fields: LogFields): void;
  error(event: string, fields: LogFields): void;
}

/** Default logger: one JSON line per warning or error on stderr; debug and info are dropped. */
export const consoleLogger: AdaptiveLogger = {
  warn(event, fields) {
    console.warn(JSON.stringify({ level: 'warn', event, ...fields }));
  },
  error(event, fields) {
    console.error(JSON.stringify({ level: 'error', event, ...fields }));
  },
};

/** Wraps a host logger so a throwing logger never changes an SDK decision. */
export function safeLogger(logger: AdaptiveLogger): Required<AdaptiveLogger> {
  const call =
    (method: keyof AdaptiveLogger) =>
    (event: string, fields: LogFields): void => {
      try {
        logger[method]?.(event, fields);
      } catch {
        // Logging must not affect control flow.
      }
    };
  return { debug: call('debug'), info: call('info'), warn: call('warn'), error: call('error') };
}

const MAX_ERROR_TEXT = 200;

/** A short, single-line description of a thrown value for logs (name and truncated message). */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const cause =
      error.cause instanceof Error ? ` (cause: ${error.cause.name}: ${error.cause.message})` : '';
    return `${error.name}: ${error.message}${cause}`
      .replaceAll(/\s+/g, ' ')
      .slice(0, MAX_ERROR_TEXT);
  }
  return typeof error;
}
