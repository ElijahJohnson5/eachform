/** Loading the project's server module (`probe.ts`) with the project's settings. */

import { existsSync } from 'node:fs';
import { relative } from 'node:path';

import type { Invocation } from './cli-io.ts';
import { CliError } from './errors.ts';
import { runProbe } from './probe.ts';
import type { ProbeRequest, ProbeResult } from './probe.ts';
import { projectPaths } from './project.ts';
import type { Project } from './project.ts';

export type ProbeOptions = Pick<ProbeRequest, 'exports' | 'users' | 'health' | 'env'>;

/** Probes the server module of `project`. Never throws. */
export function probeServer(
  invocation: Invocation,
  project: Project,
  options: ProbeOptions,
): Promise<ProbeResult> {
  const probe = invocation.io.probe ?? runProbe;
  return probe({
    root: project.root,
    server: projectPaths(project).server,
    conditions: project.file.conditions ?? [],
    ...options,
  });
}

/**
 * The server module's contract and catalog for `app`/`environment` (the probe sets
 * `EACHFORM_APP` and `EACHFORM_ENVIRONMENT`, which `projectConfig()` reads).
 *
 * @throws {CliError} EF0120 / EF0121 when the module is missing or does not load
 */
export async function exportFromServer(
  invocation: Invocation,
  project: Project,
  target?: { readonly app: string; readonly environment: string },
): Promise<Extract<ProbeResult, { ok: true }>> {
  const server = projectPaths(project).server;
  if (!existsSync(server)) {
    throw new CliError(`no server module at ${relative(project.root, server)}`, { code: 'EF0120' });
  }
  const result = await probeServer(invocation, project, {
    exports: true,
    ...(target === undefined
      ? {}
      : { env: { EACHFORM_APP: target.app, EACHFORM_ENVIRONMENT: target.environment } }),
  });
  if (!result.ok || result.contract === undefined || result.catalog === undefined) {
    throw new CliError(
      `cannot export from ${relative(project.root, server)}: ${result.ok ? 'no export in the answer' : `${result.stage}: ${result.error}`}`,
      { code: 'EF0121' },
    );
  }
  return result;
}
