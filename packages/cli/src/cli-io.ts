/** What the CLI touches outside itself: output, clock, terminal, configuration, dev tooling. */

import type { CommandContext, CommandIo } from './commands.ts';
import type { ConfigEnvironment } from './config.ts';
import type { DevIo } from './dev-io.ts';
import type { Values } from './flags.ts';
import type { ProbeRequest, ProbeResult } from './probe.ts';
import type { Project } from './project.ts';

/** Everything the CLI touches outside itself; `nodeIo()` in `bin.ts`, fakes in tests. */
export interface CliIo extends CommandIo, ConfigEnvironment {
  /** Reads all of standard input (for `--token-stdin`). */
  readonly readStdin: () => Promise<string>;
  /** For `eachform dev`: working directory, Docker, ports (default: this process; tests fake it). */
  readonly dev?: DevIo;
  /** The working directory (default: this process's). */
  readonly cwd?: string;
  /**
   * Asks for a line of text on a terminal (`secret`: without echo); absent when not interactive.
   * Commands then need the value as a flag.
   */
  readonly prompt?: (question: string, options?: { readonly secret?: boolean }) => Promise<string>;
  /** Loads the app's server module in a child Node process (default: `runProbe`; tests fake it). */
  readonly probe?: (request: ProbeRequest) => Promise<ProbeResult>;
  /** Resolves when a long-running command should stop (default: SIGINT or SIGTERM). */
  readonly untilStopped?: () => Promise<void>;
}

/** One parsed invocation, as the command modules get it. */
export interface Invocation {
  readonly io: CliIo;
  readonly name: string;
  readonly positionals: readonly string[];
  readonly values: Values;
  readonly cwd: string;
  /** `eachform.json` at or above `cwd`, when there is one. */
  readonly project: Project | undefined;
  /** Output, confirmation, `--json` and the (lazily created) management API client. */
  readonly context: CommandContext;
}
