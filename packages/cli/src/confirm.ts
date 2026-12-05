/** Asking before a change: the terminal confirms, `--yes` skips, a script without `--yes` stops. */

import type { CommandIo } from './commands.ts';
import { CliError, UsageError } from './errors.ts';
import type { Values } from './flags.ts';

/**
 * Resolves when the change may go ahead: `--yes`, or a "yes" on the terminal.
 *
 * @throws {UsageError} EF0003 (exit 2) without a terminal and without `--yes`
 * @throws {CliError} EF0004 when the user says no
 */
export async function confirmed(io: CommandIo, values: Values, question: string): Promise<void> {
  if (values['yes'] === true) return;
  if (io.confirm === undefined) {
    throw new UsageError('not a terminal, so nothing was confirmed: pass --yes', {
      code: 'EF0003',
    });
  }
  if (!(await io.confirm(question))) throw new CliError('nothing was changed', { code: 'EF0004' });
}

/** Whether a change may go ahead, without throwing: for per-file questions. */
export async function confirmedQuietly(
  io: CommandIo,
  values: Values,
  question: string,
): Promise<boolean> {
  if (values['yes'] === true) return true;
  if (io.confirm === undefined) return false;
  return io.confirm(question);
}
