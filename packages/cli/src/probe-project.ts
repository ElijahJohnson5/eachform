/** Probing the project's server (`probe-run.ts`) with the project's settings. */

import { existsSync } from 'node:fs';
import { relative } from 'node:path';

import type { Invocation } from './cli-io.ts';
import { CliError } from './errors.ts';
import { commandLabel } from './probe-command.ts';
import { probeFailureCode, runProbe } from './probe-run.ts';
import type { ProbeRequest, ProbeResult, ProbeSource } from './probe.ts';
import { projectPaths } from './project.ts';
import type { Project } from './project.ts';

export type ProbeOptions = Pick<ProbeRequest, 'exports' | 'users' | 'health' | 'env'>;

/** What describes the project's server: its module (default) or `server.command`. */
export function serverSource(project: Project): ProbeSource {
  const { server } = project.file;
  if (typeof server === 'object') return { kind: 'command', command: server };
  return { kind: 'module', path: projectPaths(project).server ?? project.root };
}

/** The server as messages name it: the module's path in the app, or the command. */
export function serverLabel(project: Project): string {
  const source = serverSource(project);
  return source.kind === 'command'
    ? commandLabel(source.command.command)
    : relative(project.root, source.path) || source.path;
}

/** Probes the server of `project`. Never throws. */
export function probeServer(
  invocation: Invocation,
  project: Project,
  options: ProbeOptions,
): Promise<ProbeResult> {
  const probe = invocation.io.probe ?? runProbe;
  return probe({
    root: project.root,
    source: serverSource(project),
    conditions: project.file.conditions ?? [],
    ...options,
  });
}

/**
 * The server's contract and catalog for `app`/`environment` (the probe sets `EACHFORM_APP` and
 * `EACHFORM_ENVIRONMENT`, which `projectConfig()` reads and a probe command must honor).
 *
 * @throws {CliError} EF0120 / EF0121 when the module is missing or does not load; EF0124 /
 *   EF0125 when the command fails or answers badly
 */
export async function exportFromServer(
  invocation: Invocation,
  project: Project,
  target?: { readonly app: string; readonly environment: string },
): Promise<Extract<ProbeResult, { ok: true }>> {
  const source = serverSource(project);
  const label = serverLabel(project);
  if (source.kind === 'module' && !existsSync(source.path)) {
    throw new CliError(`no server module at ${label}`, { code: 'EF0120' });
  }
  const result = await probeServer(invocation, project, {
    exports: true,
    ...(target === undefined
      ? {}
      : { env: { EACHFORM_APP: target.app, EACHFORM_ENVIRONMENT: target.environment } }),
  });
  if (!result.ok) {
    throw new CliError(`cannot export from ${label}: ${result.stage}: ${result.error}`, {
      code: probeFailureCode(result),
    });
  }
  if (result.contract === undefined || result.catalog === undefined) {
    throw new CliError(`cannot export from ${label}: no export in the answer`, {
      code: 'EF0121',
    });
  }
  return result;
}
