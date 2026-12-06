/**
 * `eachform dev`: the local loop in one command. It exports the contract and catalog from the
 * server module, syncs them to the linked development environment (when logged in), checks the
 * dev kit (asking to trust it on a terminal the first time), starts the local runtime and prints
 * the URLs to open. `eachform dev trust|status|down|pin` stay as they were; `dev up` is an alias.
 *
 * When linked and logged in, it also maps the project's dev tenant (`dev.tenant`) into the
 * environment through the control plane (test environments only; see `dev-tenant.ts`).
 */

import { relative } from 'node:path';

import { syncContract } from './check.ts';
import type { Invocation } from './cli-io.ts';
import { readConfig } from './config.ts';
import { confirmedQuietly } from './confirm.ts';
import type { DevIo } from './dev-io.ts';
import { nodeDevIo } from './dev-io.ts';
import { devLocal, devLocalDown } from './dev-local.ts';
import { readDevSettings } from './dev-project.ts';
import { mapDevTenant } from './dev-tenant.ts';
import { devDown, devPin, devStatus, devTrust, devUp } from './dev.ts';
import { CliError, UsageError } from './errors.ts';
import { writeExport } from './exports.ts';
import { stringFlag } from './flags.ts';
import { exportFromServer, serverLabel } from './probe-project.ts';
import { DEFAULTS, projectPaths } from './project.ts';

function devIoOf(invocation: Invocation, cwd: string): DevIo {
  return invocation.io.dev ?? { ...nodeDevIo(invocation.io), cwd };
}

/** `eachform dev trust|up|status|down|pin`. */
export async function devSubcommand(invocation: Invocation): Promise<void> {
  const { name, values, positionals } = invocation;
  const io = devIoOf(invocation, invocation.project?.root ?? invocation.cwd);
  const kit = stringFlag(values, 'kit');
  switch (name) {
    case 'dev trust':
      return devTrust(io, { kit });
    case 'dev up':
      return devUp(io, { kit });
    case 'dev status':
      return devStatus(io);
    case 'dev down':
      if (values['local'] === true) return devLocalDown(io, io.cwd, values['purge'] === true);
      return devDown(io, { purge: values['purge'] === true });
    case 'dev pin':
      return devPin(io, positionals[0] ?? '');
    default:
      throw new UsageError('unknown command');
  }
}

function loggedIn(invocation: Invocation): boolean {
  const { io } = invocation;
  const config = readConfig(io);
  return (
    (Boolean(io.env['EACHFORM_TOKEN']) || config.token !== undefined) &&
    (Boolean(io.env['EACHFORM_API_URL']) ||
      config.apiUrl !== undefined ||
      stringFlag(invocation.values, 'api-url') !== undefined)
  );
}

/** `eachform dev [--kit <dir>] [--no-sync] [--yes] [--local]`. */
export async function devCommand(invocation: Invocation): Promise<void> {
  const { values, project, context } = invocation;
  const local = values['local'] === true;
  const kit = stringFlag(values, 'kit');
  if (project === undefined) {
    if (local)
      throw new CliError(`no eachform.json in ${invocation.cwd} (or above it)`, { code: 'EF0201' });
    // An app that still has only eachform.dev.json: the old `dev up`.
    return devUp(devIoOf(invocation, invocation.cwd), { kit });
  }
  const io = devIoOf(invocation, project.root);
  const paths = projectPaths(project);
  const rel = (path: string): string => relative(project.root, path);

  const exported = await exportFromServer(invocation, project);
  for (const [path, value] of [
    [paths.contract, exported.contract],
    [paths.catalog, exported.catalog],
  ] as const) {
    if (value !== undefined && writeExport(path, value)) context.stdout(`wrote ${rel(path)}`);
  }
  context.stdout(
    `ok  exported the contract (${exported.contract?.digest ?? '?'}) from ${serverLabel(project)}`,
  );

  if (local) return devLocal(invocation, project, io);

  const app = stringFlag(values, 'app');
  const environment = stringFlag(values, 'env');
  let tenantLine: string | undefined;
  if (values['no-sync'] === true) {
    context.stdout('--  not syncing the contract (--no-sync)');
  } else if (app === undefined || environment === undefined) {
    context.stdout('--  not syncing the contract: this directory is not linked (eachform link)');
  } else if (!loggedIn(invocation)) {
    context.stdout(
      `--  not syncing the contract to ${app}/${environment}: not logged in (eachform login)`,
    );
  } else {
    const synced = await syncContract(
      invocation,
      project,
      { app, environment },
      async (question) => {
        if (!(await confirmedQuietly(context, values, question))) {
          throw new CliError(`the contract was not activated in ${app}/${environment}`, {
            code: 'EF0004',
            fix: 'Run `eachform dev --no-sync` to skip it, or pass --yes.',
          });
        }
      },
    );
    context.stdout(`ok  contract ${synced.contract} active in ${app}/${environment}`);
    const devTenant = project.file.dev?.tenant;
    if (devTenant !== undefined) {
      tenantLine = await mapDevTenant(context, app, environment, devTenant);
      context.stdout(tenantLine);
    }
  }

  const settings = await readDevSettings(project.root, invocation.io.env, kit);
  if (settings.config.pins === undefined) {
    if (
      !(await confirmedQuietly(
        context,
        values,
        `Trust the dev kit at ${settings.config.kit} and record its pins in ${rel(settings.file)}?`,
      ))
    ) {
      throw new CliError(`${rel(settings.file)} pins no dev kit yet`, { code: 'EF0402' });
    }
    await devTrust(io, { kit });
  }
  await devUp(io, { kit });

  const origin = project.file.origin ?? 'http://localhost:3000';
  const studioPath = project.file.dev?.studioPath ?? DEFAULTS.studioPath;
  context.stdout('');
  context.stdout(`Open your app:  ${origin}`);
  context.stdout(
    `Studio:         ${origin}${studioPath} (as a user your resolveUser returns with role admin)`,
  );
  const tenant = project.file.dev?.tenant;
  context.stdout(
    tenant === undefined
      ? 'Dev tenant:     set "dev.tenant" in eachform.json to your own tenant id to get the kit fixtures installed for it'
      : tenantLine?.startsWith('ok') === true
        ? `Dev tenant:     ${tenant}`
        : `Dev tenant:     ${tenant} (not mapped from here: link and log in, or map it in the Console, Tenants)`,
  );
  context.stdout('Then:           eachform doctor');
}
