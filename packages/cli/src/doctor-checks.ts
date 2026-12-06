/**
 * The checks `eachform doctor` runs (plan §12.5), as pure functions of what was gathered: the
 * app's files, the probe of its server module, the committed exports and the answers of the app
 * and the control plane. Each finding carries a stable `EF` code and one fix line (`codes.ts`).
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import type { Code } from './codes.ts';
import { fixFor } from './codes.ts';
import type { AppShape } from './detect.ts';
import { DEV_CONFIG } from './dev-config.ts';
import {
  DEFAULT_COMPONENTS,
  clientImportsOfServer,
  importsServerOnly,
  installedVersion,
  experimentalRegionImports,
  mapsWithoutBoard,
  mapsWithoutSummary,
  resolveUserTodo,
  routeFiles,
  unmappedComponents,
} from './doctor-files.ts';
import {
  catalogConditions,
  catalogKinds,
  unmappedNextToInput,
  unstyledKinds,
} from './doctor-kinds.ts';
import { navigationChecks } from './doctor-navigation.ts';
import { compareExport } from './exports.ts';
import type { ProbeResult } from './probe.ts';
import { projectPaths } from './project.ts';
import type { Project } from './project.ts';

export type Status = 'ok' | 'warn' | 'fail' | 'skip';

/** One check's outcome. */
export interface Finding {
  readonly id: string;
  readonly status: Status;
  readonly detail: string;
  /** The integration level the check belongs to (0: every app). */
  readonly level: 0 | 1 | 2 | 3 | 4;
  /** Needs the control plane (skipped with `--offline`). */
  readonly controlPlane?: boolean;
  readonly code?: Code;
  readonly fix?: string;
}

type Loaded = Extract<ProbeResult, { ok: true }>;

export const ok = (id: string, level: Finding['level'], detail: string): Finding => ({
  id,
  status: 'ok',
  level,
  detail,
});
export const skip = (
  id: string,
  level: Finding['level'],
  detail: string,
  controlPlane = false,
): Finding => ({
  id,
  status: 'skip',
  level,
  detail,
  ...(controlPlane ? { controlPlane } : {}),
});
export function problem(
  status: 'warn' | 'fail',
  id: string,
  level: Finding['level'],
  code: Code,
  detail: string,
  fix: string = fixFor(code),
  controlPlane = false,
): Finding {
  return { id, status, level, detail, code, fix, ...(controlPlane ? { controlPlane } : {}) };
}

/** The levels the server's registrations turn on (Level 1 always). */
export function enabledLevels(loaded: Loaded | undefined): ReadonlySet<number> {
  const levels = new Set([1]);
  if (loaded === undefined) return levels;
  const { registrations, storage, guardFleet } = loaded.description;
  const has = (key: string): boolean => (registrations[key]?.length ?? 0) > 0;
  if (has('pageSurfaces') || storage) levels.add(2);
  if (has('actions')) levels.add(3);
  if (has('hooks') || guardFleet.length > 0) levels.add(4);
  return levels;
}

/** The project file and the packages. */
export function fileChecks(project: Project, shape: AppShape | undefined): Finding[] {
  const findings: Finding[] = [];
  const linked =
    project.file.app === undefined || project.file.environment === undefined
      ? 'not linked yet'
      : `${project.file.app}/${project.file.environment}`;
  findings.push(ok('project', 0, `${relative(project.root, project.path)} is valid (${linked})`));
  if (existsSync(join(project.root, DEV_CONFIG))) {
    findings.push(problem('warn', 'project', 0, 'EF0203', `${DEV_CONFIG} is still there`));
  }
  const server = installedVersion(project.root, '@eachform/server');
  const react = installedVersion(project.root, '@eachform/react');
  const missing = [
    ...(server === undefined ? ['@eachform/server'] : []),
    ...(react === undefined && shape?.framework === 'next-app' ? ['@eachform/react'] : []),
  ];
  if (missing.length > 0) {
    findings.push(problem('fail', 'packages', 0, 'EF0110', `not installed: ${missing.join(', ')}`));
  } else if (react !== undefined && server !== react) {
    findings.push(
      problem(
        'fail',
        'packages',
        0,
        'EF0111',
        `@eachform/server ${server ?? '?'} but @eachform/react ${react}`,
      ),
    );
  } else {
    findings.push(
      ok(
        'packages',
        0,
        `@eachform/server ${server ?? '?'}${react === undefined ? '' : `, @eachform/react ${react}`}`,
      ),
    );
  }
  const module = projectPaths(project).server;
  const rel = relative(project.root, module);
  if (!existsSync(module)) {
    findings.push(problem('fail', 'server module', 0, 'EF0120', `no ${rel}`));
    return findings;
  }
  const source = readFileSync(module, 'utf8');
  findings.push(
    importsServerOnly(source)
      ? ok('server module', 0, `${rel} imports server-only`)
      : problem('fail', 'server module', 0, 'EF0123', `${rel} does not import 'server-only'`),
  );
  const offenders = clientImportsOfServer(project.root, module);
  findings.push(
    offenders.length === 0
      ? ok('client bundles', 0, 'no client component imports the server module or @eachform/server')
      : problem(
          'fail',
          'client bundles',
          0,
          'EF0122',
          `imported from client components: ${offenders.slice(0, 5).join(', ')}`,
        ),
  );
  if (resolveUserTodo(source)) {
    findings.push(
      problem('fail', 'resolveUser', 0, 'EF0101', `${rel} still has the TODO in resolveUser`),
    );
  }
  return findings;
}

/** `resolveUser` against an anonymous request and, with `--header`, a signed-in one. */
export function userChecks(loaded: Loaded, signedIn: boolean): Finding[] {
  if (loaded.description.resolver === 'none') {
    return [
      problem(
        'fail',
        'resolveUser',
        0,
        'EF0101',
        'the server has no resolveUser (or resolveContext)',
      ),
    ];
  }
  const findings: Finding[] = [];
  for (const user of loaded.users) {
    if (user.outcome === 'threw') {
      findings.push(
        problem(
          'fail',
          'resolveUser',
          0,
          'EF0104',
          `threw for the ${user.name} request: ${user.error ?? ''}`,
        ),
      );
    } else if (user.name === 'anonymous') {
      findings.push(
        user.outcome === 'user'
          ? problem(
              'fail',
              'resolveUser',
              0,
              'EF0102',
              `a request without credentials got tenant ${user.tenantId ?? '?'}`,
            )
          : ok('resolveUser', 0, 'a request without credentials gets no user'),
      );
    } else {
      findings.push(
        user.outcome === 'user'
          ? ok(
              'resolveUser',
              0,
              `the signed-in request is tenant ${user.tenantId ?? '?'}, user ${user.actorId ?? '?'} (${(user.roles ?? []).join(', ') || 'no roles'})`,
            )
          : problem(
              'fail',
              'resolveUser',
              0,
              'EF0103',
              'the request with your --header values got no user',
            ),
      );
    }
  }
  if (!signedIn) {
    findings.push(
      skip(
        'resolveUser',
        0,
        'not tried with a signed-in request: pass --header "cookie: <your session cookie>"',
      ),
    );
  }
  return findings;
}

/** Route, origin, exports, components, schema warnings, runtime, levels 2–4 and Studio config. */
export function serverChecks(
  project: Project,
  shape: AppShape | undefined,
  loaded: Loaded,
): Finding[] {
  const findings: Finding[] = [];
  const { description } = loaded;
  if (shape?.framework === 'next-app' && shape.appDir !== undefined) {
    const routes = routeFiles(project.root, shape.appDir, description.basePath);
    if (routes.single !== undefined) {
      findings.push(ok('route', 1, `${routes.single} serves ${description.basePath}`));
    } else if (routes.separate.length > 0) {
      findings.push(
        problem(
          'warn',
          'route',
          1,
          'EF0130',
          `separate route files for ${routes.separate.join(', ')} (one catch-all route replaces them)`,
        ),
      );
    } else {
      findings.push(
        problem('fail', 'route', 1, 'EF0130', `no route file serves ${description.basePath}`),
      );
    }
  } else {
    findings.push(
      skip(
        'route',
        1,
        'not a Next.js App Router app: mount eachform.handler at ' +
          description.basePath +
          ' yourself',
      ),
    );
  }
  if (description.origins.length === 0) {
    findings.push(problem('fail', 'origin', 1, 'EF0140', 'no allowed origin'));
  } else if (
    project.file.origin !== undefined &&
    !description.origins.includes(project.file.origin)
  ) {
    findings.push(
      problem(
        'warn',
        'origin',
        1,
        'EF0140',
        `${project.file.origin} (eachform.json) is not among ${description.origins.join(', ')}`,
      ),
    );
  } else {
    findings.push(ok('origin', 1, `allowed: ${description.origins.join(', ')}`));
  }
  const paths = projectPaths(project);
  for (const [id, path, exported, code] of [
    ['contract', paths.contract, loaded.contract, 'EF0150'],
    ['catalog', paths.catalog, loaded.catalog, 'EF0151'],
  ] as const) {
    const state = exported === undefined ? 'invalid' : compareExport(path, exported);
    findings.push(
      state === 'same'
        ? ok(
            id,
            1,
            `${relative(project.root, path)} matches the server (${exported?.digest ?? ''})`,
          )
        : problem(
            'fail',
            id,
            1,
            code,
            `${relative(project.root, path)} is ${state === 'differs' ? 'out of date' : state}`,
          ),
    );
  }
  // A region's blocks are rendered by the host itself (`blocks`), not from a components map.
  const blocks = new Set(description.registrations['blocks'] ?? []);
  const components = (description.registrations['components'] ?? []).filter(
    (name) => /^[A-Za-z][A-Za-z0-9_]*$/u.test(name) && !blocks.has(name),
  );
  const unmapped = unmappedComponents(project.root, components);
  findings.push(
    unmapped.length === 0
      ? ok(
          'components',
          1,
          `${components.length} host component(s); ${DEFAULT_COMPONENTS.size} built in`,
        )
      : problem(
          'warn',
          'components',
          1,
          'EF0152',
          `no renderer mapping found for ${unmapped.join(', ')}`,
        ),
  );
  const unstyled = unstyledKinds(project.root, catalogKinds(loaded.catalog?.document));
  if (unstyled.length > 0) {
    findings.push(
      problem(
        'warn',
        'components',
        1,
        'EF0155',
        `field kinds use the SDK's default controls while your inputs are styled: map ${unstyled.join(', ')}`,
      ),
    );
  }
  if (
    catalogConditions(loaded.catalog?.document) &&
    unmappedNextToInput(project.root, ['Reveal']).length > 0
  ) {
    findings.push(
      problem(
        'warn',
        'components',
        1,
        'EF0156',
        "conditional fields open with the SDK's default Reveal while your inputs are styled: map Reveal",
      ),
    );
  }
  const experimental = experimentalRegionImports(project.root);
  if (experimental.length > 0) {
    findings.push(
      problem(
        'fail',
        'regions',
        1,
        'EF0158',
        `${experimental.slice(0, 3).join(', ')} import${experimental.length === 1 ? 's' : ''} the removed regions-experimental entry`,
      ),
    );
  }
  for (const menu of navigationChecks(project.root, description.registrations)) {
    findings.push(
      menu.ok
        ? ok('navigation', 1, menu.detail)
        : problem('warn', 'navigation', 1, 'EF0159', menu.detail),
    );
  }
  const withoutSummary = mapsWithoutSummary(project.root);
  findings.push(
    withoutSummary.length === 0
      ? ok('summary', 1, 'summaries render with your components or the defaults alone')
      : problem(
          'warn',
          'summary',
          1,
          'EF0154',
          `${withoutSummary.slice(0, 3).join(', ')} map${withoutSummary.length === 1 ? 's' : ''} host components but not Summary: summaries use the eachform default`,
        ),
  );
  const withoutBoard = mapsWithoutBoard(project.root);
  findings.push(
    withoutBoard.length === 0
      ? ok('board', 1, 'boards render with your components or the defaults alone')
      : problem(
          'warn',
          'board',
          1,
          'EF0157',
          `${withoutBoard.slice(0, 3).join(', ')} map${withoutBoard.length === 1 ? 's' : ''} host components but not Board: boards use the eachform default`,
        ),
  );
  const diagnostics = loaded.catalog?.diagnostics ?? [];
  const warnings = [...loaded.warnings, ...diagnostics];
  findings.push(
    warnings.length === 0
      ? ok('schemas', 1, 'no schema conversion warnings')
      : problem(
          'warn',
          'schemas',
          1,
          'EF0153',
          `${warnings.length} warning(s): ${warnings.slice(0, 3).join('; ')}`,
        ),
  );
  if (!description.runtime) {
    findings.push(
      problem(
        'fail',
        'runtime',
        1,
        'EF0170',
        'no runtime connection (EACHFORM_RUNTIME_URL, _KEY_ID, _SECRET)',
      ),
    );
  } else if (loaded.health === undefined || !loaded.health.reachable) {
    findings.push(problem('fail', 'runtime', 1, 'EF0171', loaded.health?.detail ?? 'not probed'));
  } else {
    findings.push(
      loaded.health.healthy
        ? ok('runtime', 1, loaded.health.detail)
        : problem(
            'fail',
            'runtime',
            1,
            'EF0171',
            `reachable but not healthy: ${loaded.health.detail}`,
          ),
    );
  }
  findings.push(
    loaded.installationIndex === undefined
      ? skip('installation index', 1, 'not configured (optional)')
      : loaded.installationIndex.state === 'usable'
        ? ok('installation index', 1, loaded.installationIndex.detail)
        : problem('warn', 'installation index', 1, 'EF0172', loaded.installationIndex.detail),
  );
  findings.push(
    description.storage
      ? ok('storage', 2, 'feature storage configured')
      : problem(
          'fail',
          'storage',
          2,
          'EF0190',
          'pages are registered but no feature storage is configured',
        ),
  );
  findings.push(
    description.audit
      ? ok('audit', 3, 'audit sink configured')
      : problem(
          'fail',
          'audit',
          3,
          'EF0191',
          'actions are registered but no audit sink is configured',
        ),
  );
  findings.push(
    description.guardFleet.length > 0
      ? ok('guard fleet', 4, `runtimes: ${description.guardFleet.join(', ')}`)
      : skip('guard fleet', 4, 'one runtime (no EACHFORM_GUARD_FLEET)'),
  );
  if (!description.studio.enabled) {
    findings.push(
      problem(
        'warn',
        'studio',
        1,
        'EF0180',
        'the server has no `studio` option, so /studio/* answers 404',
      ),
    );
  } else if (!description.studio.custom && !description.studio.environment) {
    findings.push(
      problem(
        'fail',
        'studio',
        1,
        'EF0180',
        'EACHFORM_STUDIO_URL and EACHFORM_STUDIO_BROKER_TOKEN are not set',
        fixFor('EF0180'),
        true,
      ),
    );
  } else {
    findings.push(
      ok(
        'studio',
        1,
        description.studio.custom ? 'custom Studio handlers' : 'Studio relay configured',
      ),
    );
  }
  return findings;
}
