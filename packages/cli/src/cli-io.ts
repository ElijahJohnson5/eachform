/** What the CLI touches outside itself: output, clock, terminal, configuration, dev tooling. */

import type { CommandIo } from './commands.ts';
import type { ConfigEnvironment } from './config.ts';
import type { DevIo } from './dev-io.ts';

/** Everything the CLI touches outside itself; `nodeIo()` in `bin.ts`, fakes in tests. */
export interface CliIo extends CommandIo, ConfigEnvironment {
  /** Reads all of standard input (for `--token-stdin`). */
  readonly readStdin: () => Promise<string>;
  /** For `eachform dev`: working directory, Docker, ports (default: this process; tests fake it). */
  readonly dev?: DevIo;
}
