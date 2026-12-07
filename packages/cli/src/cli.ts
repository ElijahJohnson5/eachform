/**
 * `eachform`: the command-line client. Integrator commands (`init`, `link`, `dev`, `doctor`,
 * `check`, `contracts sync`), operator commands (`ship`, `features`, `status`, `rollback`,
 * `disable`, `templates offer`, `reviews`, `policy`, `suites`, `evidence`, `plan`), and the old
 * lifecycle commands as deprecated aliases (`aliases.ts`, ADR-0032).
 *
 * App and environment come from `--app`/`--env`, then `EACHFORM_APP`/`EACHFORM_ENVIRONMENT`, then
 * `eachform.json` (`project.ts`). The API URL and token come from flags, then `EACHFORM_API_URL` /
 * `EACHFORM_TOKEN` / `EACHFORM_CA_FILE`, then the config file `eachform login` writes; tokens are
 * never printed. Exit codes: 0 success, 1 failure, 2 usage error (and, for `check --candidate`,
 * a change that needs review). Errors carry an `EF` code and one fix line (`codes.ts`).
 */

import { parseArgs } from 'node:util';

import { RENAMED, aliasOf, deprecationNote } from './aliases.ts';
import { authoringServe } from './authoring-serve.ts';
import { checkCommand, contractsSync } from './check.ts';
import type { CliIo, Invocation } from './cli-io.ts';
import { COMMANDS, isCommand } from './command-table.ts';
import type { CommandName } from './command-table.ts';
import type { CommandContext } from './commands.ts';
import { devCommand, devSubcommand } from './dev-command.ts';
import { doctorCommand } from './doctor.ts';
import { CliError, UsageError, printable } from './errors.ts';
import { evidenceDispatch, isEvidenceCommand } from './evidence-commands.ts';
import { seconds } from './flags.ts';
import type { CommandSpec, Values } from './flags.ts';
import { DEFAULT_TIMEOUT_MS } from './http.ts';
import type { ManagementClient } from './http.ts';
import { initCommand } from './init.ts';
import { legacyDispatch } from './legacy-commands.ts';
import { linkCommand } from './link.ts';
import { changeCommand, featuresCommand, statusCommand } from './operate.ts';
import { planCommand } from './plan/commands.ts';
import { isPolicyCommand, policyDispatch } from './policy-commands.ts';
import { loadProject, projectPaths } from './project.ts';
import type { Project } from './project.ts';
import { isPublicationCommand, publicationDispatch } from './publication-commands.ts';
import { isReviewCommand, reviewDispatch } from './review-commands.ts';
import { clientFor, login, logout } from './session.ts';
import { shipCommand } from './ship.ts';
import { templatesOffer } from './templates.ts';
import { USAGE, USAGE_ALL, versionBanner } from './usage.ts';

export { CLI_VERSION, USAGE, USAGE_ALL, versionBanner } from './usage.ts';
export type { CliIo } from './cli-io.ts';

/**
 * Fills in what the command takes and the user did not pass: `--app`/`--env` from the
 * environment and `eachform.json`, and the export paths for `plan check|build`.
 */
export function withProjectDefaults(
  name: string,
  spec: CommandSpec,
  values: Values,
  project: Project | undefined,
  env: Readonly<Record<string, string | undefined>>,
): Values {
  const filled: Record<string, Values[string]> = { ...values };
  const fill = (flag: string, value: string | undefined): void => {
    if (Object.hasOwn(spec.options, flag) && filled[flag] === undefined && value) {
      filled[flag] = value;
    }
  };
  // `link` chooses the app and environment; the project's current ones are only its default.
  if (name !== 'link') {
    fill('app', env['EACHFORM_APP'] || project?.file.app);
    fill('env', env['EACHFORM_ENVIRONMENT'] || project?.file.environment);
  }
  if (project !== undefined && (name === 'plan check' || name === 'plan build')) {
    const paths = projectPaths(project);
    fill('catalog', paths.catalog);
    fill('contract', paths.contract);
  }
  return filled;
}

async function dispatch(invocation: Invocation): Promise<void> {
  const { io, name, positionals, values, context } = invocation;
  switch (name) {
    case 'login':
      return login(io, values);
    case 'logout':
      return logout(io);
    case 'init':
      return initCommand(invocation);
    case 'link':
      return linkCommand(invocation);
    case 'doctor':
      return doctorCommand(invocation);
    case 'check':
      return checkCommand(invocation);
    case 'contracts sync':
      return contractsSync(invocation);
    case 'dev':
      return devCommand(invocation);
    case 'authoring serve':
      return authoringServe(invocation);
    case 'ship':
      return shipCommand(invocation);
    case 'features':
      return featuresCommand(invocation);
    case 'status':
      return statusCommand(invocation);
    case 'templates offer':
      return templatesOffer(invocation);
    case 'plan check':
    case 'plan build':
      return planCommand(io, name, positionals, values);
    default:
  }
  if (name.startsWith('dev ')) return devSubcommand(invocation);
  if ((name === 'disable' || name === 'rollback') && aliasOf(name, positionals) === undefined) {
    return changeCommand(invocation);
  }
  if (name === 'enable') return changeCommand(invocation);
  const internal = RENAMED[name] ?? name;
  if (isPublicationCommand(internal)) {
    return publicationDispatch(context, internal, positionals, values);
  }
  if (isReviewCommand(internal)) return reviewDispatch(context, internal, positionals, values);
  if (isPolicyCommand(internal)) return policyDispatch(context, internal, positionals, values);
  if (isEvidenceCommand(internal)) return evidenceDispatch(context, internal, positionals, values);
  return legacyDispatch(context, internal, positionals, values);
}

/** Splits `argv` into a command name (one or two words) and the rest. */
function resolveCommand(argv: readonly string[]): { name: CommandName; rest: readonly string[] } {
  const [first = '', second = ''] = argv;
  const two = `${first} ${second}`;
  if (isCommand(two)) return { name: two, rest: argv.slice(2) };
  if (isCommand(first)) return { name: first, rest: argv.slice(1) };
  const group = Object.keys(COMMANDS).filter((name) => name.startsWith(`${first} `));
  if (group.length > 0) {
    throw new UsageError(
      `${first} needs a subcommand: ${group.map((name) => name.split(' ')[1]).join(', ')}`,
    );
  }
  throw new UsageError(`unknown command ${printable(first, 60)}; run eachform --help`);
}

/** The invocation's context: output, `--json` and a management client made on first use. */
function contextFor(io: CliIo, values: Values, project: Project | undefined): CommandContext {
  const waiting = values['wait'] === true;
  const timeoutMs = waiting
    ? DEFAULT_TIMEOUT_MS
    : seconds(values, DEFAULT_TIMEOUT_MS / 1000) * 1000;
  // Created on first use, so local argument and file checks report before settings problems.
  let client: ManagementClient | undefined;
  return {
    ...io,
    get client(): ManagementClient {
      client ??= clientFor(io, values, timeoutMs, project);
      return client;
    },
    json: values['json'] === true,
  };
}

/**
 * Runs one CLI invocation and returns its exit code. Never throws: errors are printed to stderr
 * (with the request's trace id for API errors).
 */
export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
      const all = argv.includes('--all') || argv[1] === 'all';
      io.stdout(all ? USAGE_ALL : USAGE);
      return argv.length === 0 ? 2 : 0;
    }
    if (argv[0] === '--version' || argv[0] === 'version') {
      io.stdout(versionBanner());
      return 0;
    }
    const { name, rest } = resolveCommand(argv);
    const spec = COMMANDS[name];
    if (spec === undefined) throw new UsageError('unknown command');
    let parsed;
    try {
      parsed = parseArgs({
        args: [...rest],
        options: spec.options,
        allowPositionals: true,
        strict: true,
      });
    } catch (error) {
      throw new UsageError(
        `${name}: ${error instanceof Error ? error.message : 'invalid arguments'}`,
      );
    }
    const optional = spec.optional?.length ?? 0;
    const count = parsed.positionals.length;
    if (count < spec.positionals.length || count > spec.positionals.length + optional) {
      const expected = [
        ...spec.positionals.map((positional) => `<${positional}>`),
        ...(spec.optional ?? []).map((positional) => `[<${positional}>]`),
      ].join(' ');
      throw new UsageError(`usage: eachform ${name}${expected ? ` ${expected}` : ''} [options]`);
    }
    const note = deprecationNote(name, parsed.positionals, parsed.values);
    if (note !== undefined) io.stderr(note);
    const cwd = io.cwd ?? process.cwd();
    const project = name === 'init' ? undefined : loadProject(cwd);
    const values = withProjectDefaults(name, spec, parsed.values, project, io.env);
    await dispatch({
      io,
      name,
      positionals: parsed.positionals,
      values,
      cwd,
      project,
      context: contextFor(io, values, project),
    });
    return 0;
  } catch (error) {
    const failure =
      error instanceof CliError
        ? error
        : new CliError(
            `unexpected failure: ${printable(error instanceof Error ? error.message : String(error), 300)}`,
          );
    reportError(io, failure, argv.includes('--json'));
    return failure.exitCode;
  }
}

/**
 * Prints an error: `error[EF…]: message`, `fix: …` and the trace id; with `--json`, one JSON
 * object `{ "error": { code, message, fix, traceId? } }` on stderr instead.
 */
function reportError(io: CliIo, error: CliError, json: boolean): void {
  if (json) {
    io.stderr(
      JSON.stringify({
        error: {
          code: error.code,
          message: error.message,
          fix: error.fix,
          ...(error.traceId === undefined ? {} : { traceId: error.traceId }),
        },
      }),
    );
    return;
  }
  io.stderr(`error[${error.code}]: ${error.message}`);
  io.stderr(`  fix: ${error.fix}`);
  if (error.traceId !== undefined) io.stderr(`  trace id: ${error.traceId}`);
}
