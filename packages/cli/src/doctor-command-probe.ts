/**
 * `eachform doctor` for a server described by a command (`server.command`, a host in any
 * language). The command answers what `describe()` does, plus the contract and catalog, so every
 * check of those runs as for a TS module. The checks that need `@eachform/server` or a TS server
 * module are skipped as not applicable, never failed:
 *
 * - `packages`: `@eachform/server` (only `@eachform/react` is reported, when installed)
 * - `server module`: its `import 'server-only'` and the `resolveUser` TODO
 * - `client bundles`: client components importing the server module
 * - `resolveUser` tried with an anonymous and a signed-in request (the probe cannot send requests)
 * - `runtime` health and the `installation index` (the module probe asks the running SDK)
 */

import { ok, problem, skip } from './doctor-finding.ts';
import type { Finding } from './doctor-finding.ts';
import { serverLabel } from './probe-project.ts';
import type { ProbeDescription, ProbeResult } from './probe.ts';
import type { Project } from './project.ts';

/** The project-file and package checks. */
export function commandFileChecks(project: Project, react: string | undefined): Finding[] {
  const described = `the server is described by \`${serverLabel(project)}\``;
  return [
    react === undefined
      ? skip('packages', 0, `not applicable: ${described}, not @eachform/server`)
      : ok('packages', 0, `@eachform/react ${react} (${described})`),
    skip(
      'server module',
      0,
      `not applicable: ${described}, not a TS module ('server-only' and the resolveUser TODO)`,
    ),
    skip('client bundles', 0, 'not applicable: no TS server module to keep out of them'),
  ];
}

/** Whether the server resolves users at all; the requests themselves are not tried. */
export function commandUserChecks(loaded: Extract<ProbeResult, { ok: true }>): Finding[] {
  const { resolver } = loaded.description;
  if (resolver === 'none') {
    return [problem('fail', 'resolveUser', 0, 'EF0101', 'the server resolves no user')];
  }
  return [
    skip(
      'resolveUser',
      0,
      `not applicable: a command probe sends no requests (the server uses ${resolver}); try an anonymous and a signed-in request against the running app`,
    ),
  ];
}

/** The runtime connection is configured; its health and the installation index are not asked. */
export function commandRuntimeChecks(description: ProbeDescription): Finding[] {
  return [
    description.runtime
      ? skip('runtime', 1, 'configured; its health is not applicable to a command probe')
      : problem(
          'fail',
          'runtime',
          1,
          'EF0170',
          'no runtime connection (EACHFORM_RUNTIME_URL, _KEY_ID, _SECRET)',
        ),
    skip(
      'installation index',
      1,
      description.installationIndex
        ? 'configured; not applicable to a command probe'
        : 'not configured (optional)',
    ),
  ];
}
