/**
 * `eachform doctor [--json] [--offline] [--url <app url>] [--header "name: value"]…`: checks the
 * host integration end to end and prints one line per check, each problem with an `EF` code and
 * one fix (plan §12.5). Exit 1 when any check fails; warnings and skipped checks do not fail.
 *
 * It loads the server module in a child process (`probe.ts`) to ask `describe()`, the exports,
 * `resolveUser` (an anonymous request, and a signed-in one built from `--header`), runtime health
 * and the installation index, or runs the server's probe command (`server.command`) for the
 * description and exports, skipping what only a TS module can answer (`doctor-command-probe.ts`);
 * reads the app's files; calls the running app (`--url`, else the
 * project's origin) and, unless `--offline`, the control plane. Only the checks for the levels the
 * server's registrations enable run. The dev tenant (`dev.tenant`) must be mapped in the linked
 * environment.
 */

import { relative } from 'node:path';

import type { Invocation } from './cli-io.ts';
import { listTenants } from './control-plane.ts';
import type { TenantRef } from './control-plane.ts';
import { detectApp } from './detect.ts';
import type { AppShape } from './detect.ts';
import { enabledLevels, fileChecks, serverChecks, userChecks } from './doctor-checks.ts';
import { commandUserChecks } from './doctor-command-probe.ts';
import { ok, problem, skip } from './doctor-finding.ts';
import type { Finding } from './doctor-finding.ts';
import { ApiError, CliError, UsageError } from './errors.ts';
import { listFlag, stringFlag } from './flags.ts';
import type { ManagementClient } from './http.ts';
import { probeServer, serverLabel, serverSource } from './probe-project.ts';
import { probeFailureCode } from './probe-run.ts';
import type { ProbeResult, ProbeUserRequest } from './probe.ts';
import { requireProject } from './project.ts';
import type { Project } from './project.ts';
import { clientFor, whoAmI } from './session.ts';
import { grantFlags, installedWarnings, recordOperations } from './unreachable-ui.ts';
import type { TenantWarning } from './unreachable-ui.ts';

const LABEL = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', skip: '--  ' } as const;

function headersOf(values: readonly string[]): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const value of values) {
    const at = value.indexOf(':');
    if (at <= 0)
      throw new UsageError(
        `--header must be "name: value", not ${JSON.stringify(value.slice(0, 40))}`,
      );
    headers[value.slice(0, at).trim().toLowerCase()] = value.slice(at + 1).trim();
  }
  return headers;
}

async function get(url: string, headers: Record<string, string>): Promise<number | string> {
  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(3000),
      redirect: 'manual',
    });
    await response.body?.cancel();
    return response.status;
  } catch (error) {
    return error instanceof Error
      ? error.cause instanceof Error
        ? error.cause.message
        : error.message
      : 'failed';
  }
}

/** The running app: is the route mounted, and does the Studio endpoint answer? */
async function appChecks(
  base: string,
  explicit: boolean,
  loaded: Extract<ProbeResult, { ok: true }>,
  headers: Record<string, string>,
): Promise<Finding[]> {
  const path = loaded.description.basePath;
  const [route, studio] = await Promise.all([
    get(`${base}${path}/slots`, headers),
    get(`${base}${path}/studio/capabilities`, headers),
  ]);
  if (typeof route === 'string') {
    return [
      explicit
        ? problem('fail', 'route reachable', 1, 'EF0131', `${base}${path}: ${route}`)
        : problem(
            'warn',
            'route reachable',
            1,
            'EF0131',
            `${base} does not answer (is the app running? pass --url)`,
          ),
    ];
  }
  const findings: Finding[] = [
    route === 405
      ? ok('route reachable', 1, `${base}${path}/slots answers (405 to GET, as expected)`)
      : problem(
          'fail',
          'route reachable',
          1,
          'EF0130',
          `${base}${path}/slots answered ${route}, not the Eachform handler's 405`,
        ),
  ];
  if (loaded.description.studio.enabled) {
    findings.push(
      studio === 503
        ? problem(
            'fail',
            'studio endpoint',
            1,
            'EF0180',
            'the Studio relay answers 503 studio_not_configured',
            undefined,
            true,
          )
        : typeof studio === 'string' || studio === 404 || studio >= 500
          ? problem(
              'fail',
              'studio endpoint',
              1,
              'EF0181',
              `${path}/studio/capabilities answered ${studio}`,
              undefined,
              true,
            )
          : ok(
              'studio endpoint',
              1,
              `${path}/studio/capabilities answers (${studio}${studio === 401 || studio === 403 ? ': sign in as an admin to use it' : ''})`,
            ),
    );
  }
  return findings;
}

/** Credentials, link and the app/environment on the control plane. */
async function controlPlaneChecks(invocation: Invocation, project: Project): Promise<Finding[]> {
  const findings: Finding[] = [];
  let client;
  try {
    client = clientFor(invocation.io, invocation.values, 10_000, project);
  } catch (error) {
    if (error instanceof CliError) {
      return [problem('fail', 'credentials', 1, error.code, error.message, error.fix, true)];
    }
    throw error;
  }
  try {
    const who = await whoAmI(client);
    findings.push(
      ok(
        'credentials',
        1,
        `logged in to ${client.baseUrl}${who === undefined ? '' : ` as ${who}`}`,
      ),
    );
  } catch (error) {
    if (error instanceof CliError)
      return [problem('fail', 'credentials', 1, error.code, error.message, error.fix, true)];
    throw error;
  }
  const { app, environment } = project.file;
  if (app === undefined || environment === undefined) {
    findings.push(
      problem(
        'fail',
        'linked',
        1,
        'EF0161',
        `${relative(project.root, project.path)} names no app/environment`,
        undefined,
        true,
      ),
    );
    return findings;
  }
  let tenants: readonly TenantRef[];
  try {
    tenants = await listTenants(client, app, environment);
    findings.push(ok('linked', 1, `${app}/${environment} exists`));
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    findings.push(
      error instanceof ApiError && error.status === 404
        ? problem(
            'fail',
            'linked',
            1,
            'EF0163',
            `${client.baseUrl} has no ${app}/${environment}`,
            undefined,
            true,
          )
        : problem('fail', 'linked', 1, error.code, error.message, error.fix, true),
    );
    return findings;
  }
  findings.push(devTenantFinding(project, tenants, `${app}/${environment}`));
  findings.push(...(await unreachableFindings(client, app, environment)));
  return findings;
}

/**
 * Installed features with UI the runtime always withholds for a permission (DF-1) or for records
 * the installation does not grant (DF-7c): one warning each, with the control plane's remedy as
 * the fix. Never a failure: grants can change later.
 */
export async function unreachableFindings(
  client: ManagementClient,
  app: string,
  environment: string,
): Promise<Finding[]> {
  const id = 'UI permissions';
  let warnings: readonly TenantWarning[];
  try {
    warnings = await installedWarnings(client, app, environment);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    return [skip(id, 1, `could not list installations: ${error.message}`, true)];
  }
  if (warnings.length === 0) {
    return [ok(id, 1, `no installed feature in ${app}/${environment} has UI that never shows`)];
  }
  return warnings.map((warning) => {
    // `--operations` sets a collection's operations exactly: one value for every warning of
    // this installation.
    const installation = warnings.filter(
      (other) => other.tenant === warning.tenant && other.feature === warning.feature,
    );
    const flags = grantFlags(warning, recordOperations(installation));
    return problem(
      'warn',
      id,
      1,
      'EF0165',
      `${warning.feature} for ${warning.tenant}: ${warning.message}`,
      `${warning.remedy}${flags === undefined ? '' : ` From here: eachform ship <dir> --to ${warning.tenant} ${flags}`}`,
      true,
    );
  });
}

/** The project's `dev.tenant` is mapped in the linked environment (and opted in to Studio). */
export function devTenantFinding(
  project: Project,
  tenants: readonly TenantRef[],
  target: string,
): Finding {
  const wanted = project.file.dev?.tenant;
  if (wanted === undefined) {
    return skip(
      'dev tenant',
      1,
      `no "dev.tenant" in eachform.json (${tenants.length} tenant(s) mapped in ${target})`,
      true,
    );
  }
  const mapped = tenants.find((tenant) => tenant.externalId === wanted);
  if (mapped === undefined) {
    return problem(
      'fail',
      'dev tenant',
      1,
      'EF0164',
      `${wanted} is not mapped in ${target}`,
      undefined,
      true,
    );
  }
  if (!mapped.studioEnabled) {
    return problem(
      'warn',
      'dev tenant',
      1,
      'EF0181',
      `${wanted} is mapped in ${target} but not opted in to Studio`,
      'Opt it in to Studio in the Console (Tenants), or run `eachform dev` with an owner token that has apps:write.',
      true,
    );
  }
  return ok('dev tenant', 1, `${wanted} is mapped in ${target} (Studio on)`);
}

/** `eachform doctor`. */
export async function doctorCommand(invocation: Invocation): Promise<void> {
  const { context, values, cwd } = invocation;
  const project = invocation.project ?? requireProject(cwd);
  const offline = values['offline'] === true;
  const headers = headersOf(listFlag(values, 'header'));
  const signedIn = Object.keys(headers).length > 0;
  let shape: AppShape | undefined;
  try {
    shape = detectApp(project.root);
  } catch {
    shape = undefined;
  }
  const findings = fileChecks(project, shape);
  const users: ProbeUserRequest[] = [
    { name: 'anonymous', headers: {} },
    ...(signedIn ? [{ name: 'signed-in', headers }] : []),
  ];
  const result = findings.some((finding) => finding.code === 'EF0120')
    ? undefined
    : await probeServer(invocation, project, { exports: true, users, health: true });
  const loaded = result?.ok === true ? result : undefined;
  const command = serverSource(project).kind === 'command';
  if (result !== undefined && !result.ok) {
    findings.push(
      problem(
        'fail',
        'server module',
        0,
        probeFailureCode(result),
        `${result.stage}: ${result.error}`,
      ),
    );
  }
  if (loaded !== undefined) {
    const target = `${loaded.description.appId}/${loaded.description.environment}`;
    findings.push(
      command
        ? ok('server module', 0, `\`${serverLabel(project)}\` describes ${target}`)
        : ok('server module', 0, `exports ${loaded.exportName} (${target})`),
    );
    findings.push(
      ...(command ? commandUserChecks(loaded) : userChecks(loaded, signedIn)),
      ...serverChecks(project, shape, loaded),
    );
    const url = stringFlag(values, 'url') ?? project.file.origin;
    if (url !== undefined) {
      findings.push(
        ...(await appChecks(
          url.replace(/\/+$/u, ''),
          stringFlag(values, 'url') !== undefined,
          loaded,
          headers,
        )),
      );
    }
  }
  findings.push(
    ...(offline
      ? [
          skip(
            'control plane',
            1,
            'skipped (--offline): credentials, link, app/environment, dev tenant',
            true,
          ),
        ]
      : await controlPlaneChecks(invocation, project)),
  );
  const levels = enabledLevels(loaded);
  const shown = findings.filter((finding) => finding.level === 0 || levels.has(finding.level));
  const failed = shown.filter((finding) => finding.status === 'fail');
  const warned = shown.filter((finding) => finding.status === 'warn');
  if (context.json) {
    context.stdout(
      JSON.stringify(
        {
          root: project.root,
          levels: [...levels].toSorted((a, b) => a - b),
          ok: failed.length === 0,
          checks: shown,
        },
        null,
        2,
      ),
    );
  } else {
    context.stdout(
      `eachform doctor: ${project.root} (level${levels.size > 1 ? 's' : ''} ${[...levels].toSorted((a, b) => a - b).join(', ')})`,
    );
    for (const finding of shown) {
      context.stdout(`  ${LABEL[finding.status]}  ${finding.id.padEnd(18)} ${finding.detail}`);
      if (finding.code !== undefined && finding.status !== 'ok') {
        context.stdout(`        ${finding.code}: ${finding.fix ?? ''}`);
      }
    }
    context.stdout(
      `${shown.length - failed.length - warned.length} ok, ${warned.length} warning(s), ${failed.length} failed`,
    );
  }
  if (failed.length > 0) {
    throw new CliError(`${failed.length} check(s) failed`, {
      code: failed[0]?.code ?? 'EF0001',
      fix: 'Fix the checks marked FAIL above (each says how), then run eachform doctor again.',
    });
  }
}
