/**
 * `eachform`: command-line client for the control plane's management API, and the local dev
 * runtime (`eachform dev`, see `dev.ts`).
 *
 * Settings come from flags, then `EACHFORM_API_URL` / `EACHFORM_TOKEN` / `EACHFORM_CA_FILE`, then
 * the config file that `eachform login` writes (see `config.ts`). Tokens are never printed.
 * Exit codes: 0 success, 1 failure (API error, failed build, invalid input), 2 usage error.
 */

import { parseArgs } from 'node:util';

import type { CliIo } from './cli-io.ts';
import { COMMANDS, isCommand } from './command-table.ts';
import type { CommandName } from './command-table.ts';
import {
  buildStart,
  buildStatus,
  changeInstallation,
  check,
  contractsActivate,
  contractsPush,
  featurePush,
  install,
  installationsList,
  releaseApprove,
} from './commands.ts';
import type { CommandContext, WaitOptions } from './commands.ts';
import { devDown, devPin, devStatus, devTrust, devUp, nodeDevIo } from './dev.ts';
import { CliError, UsageError, printable } from './errors.ts';
import { evidenceDispatch, evidenceFlag, isEvidenceCommand } from './evidence-commands.ts';
import { collectionOperations, listFlag, requiredFlag, seconds, stringFlag } from './flags.ts';
import type { Values } from './flags.ts';
import { DEFAULT_TIMEOUT_MS } from './http.ts';
import type { ManagementClient } from './http.ts';
import { planCommand } from './plan/commands.ts';
import { isPolicyCommand, policyDispatch } from './policy-commands.ts';
import { isPublicationCommand, publicationDispatch } from './publication-commands.ts';
import { isReviewCommand, reviewDispatch } from './review-commands.ts';
import { clientFor, login, logout } from './session.ts';
import { USAGE, versionBanner } from './usage.ts';

export { CLI_VERSION, USAGE, versionBanner } from './usage.ts';
export type { CliIo } from './cli-io.ts';

function wait(values: Values): WaitOptions {
  const waiting = values['wait'] === true;
  return { wait: waiting, timeoutSeconds: seconds(values, 900), intervalMs: 2000 };
}

async function dispatch(
  io: CliIo,
  name: CommandName,
  positionals: readonly string[],
  values: Values,
) {
  if (name === 'login') return login(io, values);
  if (name === 'logout') return logout(io);
  if (name.startsWith('dev ')) return dev(io, name, positionals, values);
  if (name === 'plan check' || name === 'plan build')
    return planCommand(io, name, positionals, values);
  const waiting = values['wait'] === true;
  const timeoutMs = waiting
    ? DEFAULT_TIMEOUT_MS
    : seconds(values, DEFAULT_TIMEOUT_MS / 1000) * 1000;
  // Created on first use, so local argument and file checks report before settings problems.
  let client: ManagementClient | undefined;
  const context: CommandContext = {
    ...io,
    get client(): ManagementClient {
      client ??= clientFor(io, values, timeoutMs);
      return client;
    },
    json: values['json'] === true,
  };
  if (isPublicationCommand(name)) return publicationDispatch(context, name, positionals, values);
  if (isReviewCommand(name)) return reviewDispatch(context, name, positionals, values);
  if (isPolicyCommand(name)) return policyDispatch(context, name, positionals, values);
  if (isEvidenceCommand(name)) return evidenceDispatch(context, name, positionals, values);
  const [first = '', second = ''] = positionals;
  const target = () => ({
    app: check.app(requiredFlag(values, 'app')),
    environment: check.environment(requiredFlag(values, 'env')),
    tenant: check.tenant(first),
    feature: check.feature(second),
  });
  switch (name) {
    case 'contracts push':
      return contractsPush(
        context,
        first,
        check.app(requiredFlag(values, 'app')),
        check.environment(requiredFlag(values, 'env')),
        stringFlag(values, 'catalog'),
      );
    case 'contracts activate':
      return contractsActivate(
        context,
        check.digest(first, 'contract digest'),
        check.app(requiredFlag(values, 'app')),
        check.environment(requiredFlag(values, 'env')),
      );
    case 'feature push': {
      const feature = stringFlag(values, 'feature');
      return featurePush(
        context,
        first,
        check.app(requiredFlag(values, 'app')),
        feature === undefined ? undefined : check.feature(feature),
      );
    }
    case 'build start': {
      const revisionText = requiredFlag(values, 'revision');
      if (!/^[1-9]\d{0,14}$/u.test(revisionText)) {
        throw new UsageError('--revision must be a positive integer');
      }
      return buildStart(
        context,
        {
          app: check.app(requiredFlag(values, 'app')),
          feature: check.feature(requiredFlag(values, 'feature')),
          revision: Number(revisionText),
          environment: check.environment(requiredFlag(values, 'env')),
        },
        wait(values),
      );
    }
    case 'build status':
      return buildStatus(context, check.uuid(first, 'build id'), wait(values));
    case 'release approve':
      return releaseApprove(
        context,
        check.uuid(first, 'build id'),
        check.digest(requiredFlag(values, 'digest'), '--digest'),
        stringFlag(values, 'trust-root'),
        evidenceFlag(values),
      );
    case 'install':
      return install(
        context,
        target(),
        check.digest(requiredFlag(values, 'artifact'), '--artifact'),
        listFlag(values, 'grant').map((grant) => check.name(grant, '--grant (a permission name)')),
        listFlag(values, 'collection').map((collection) => check.name(collection, '--collection')),
        collectionOperations(listFlag(values, 'operations')),
      );
    case 'disable':
    case 'rollback': {
      const reason = requiredFlag(values, 'reason').trim();
      if (reason.length === 0 || reason.length > 1000) {
        throw new UsageError('--reason must be 1 to 1000 characters');
      }
      return changeInstallation(context, name, target(), reason);
    }
    case 'installations list':
      return installationsList(
        context,
        check.app(requiredFlag(values, 'app')),
        check.environment(requiredFlag(values, 'env')),
      );
    default:
      throw new UsageError('unknown command');
  }
}

async function dev(
  io: CliIo,
  name: CommandName,
  positionals: readonly string[],
  values: Values,
): Promise<void> {
  const devIo = io.dev ?? nodeDevIo(io);
  const kit = stringFlag(values, 'kit');
  switch (name) {
    case 'dev trust':
      return devTrust(devIo, { kit });
    case 'dev up':
      return devUp(devIo, { kit });
    case 'dev status':
      return devStatus(devIo);
    case 'dev down':
      return devDown(devIo, { purge: values['purge'] === true });
    case 'dev pin':
      return devPin(devIo, positionals[0] ?? '');
    default:
      throw new UsageError('unknown command');
  }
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

/**
 * Runs one CLI invocation and returns its exit code. Never throws: errors are printed to stderr
 * (with the request's trace id for API errors).
 */
export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
      io.stdout(USAGE);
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
    if (parsed.positionals.length !== spec.positionals.length) {
      const expected = spec.positionals.map((positional) => `<${positional}>`).join(' ');
      throw new UsageError(`usage: eachform ${name}${expected ? ` ${expected}` : ''} [options]`);
    }
    await dispatch(io, name, parsed.positionals, parsed.values);
    return 0;
  } catch (error) {
    if (error instanceof CliError) {
      io.stderr(`error: ${error.message}`);
      if (error.traceId !== undefined) io.stderr(`trace id: ${error.traceId}`);
      return error.exitCode;
    }
    io.stderr(
      `error: unexpected failure: ${printable(error instanceof Error ? error.message : String(error), 300)}`,
    );
    return 1;
  }
}
