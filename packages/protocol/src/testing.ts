import { ProtocolError } from './errors.ts';
import type { Stage } from './errors.ts';

/**
 * Test helper: runs `fn` and returns the stage of the {@link ProtocolError} it throws, or
 * `undefined` if it returns normally. Any other error is rethrown.
 */
export function stageOf(fn: () => unknown): Stage | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof ProtocolError) return error.stage;
    throw error;
  }
  return undefined;
}
