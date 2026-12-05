/**
 * `eachform dev` settings from the project file (`dev` in `eachform.json`), or from the old
 * `eachform.dev.json` with a deprecation note. Without an app-maintained `eachform.local.json`
 * (`dev.config`), the runtime's installation config is generated from the exported contract.
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { DEV_CONFIG, parseDevConfig, writeDevConfigPins as writeLegacyPins } from './dev-config.ts';
import type { DevConfig } from './dev-config.ts';
import { STATE_DIR } from './dev-state.ts';
import { DEVKIT_MANIFEST } from './devkit-manifest.ts';
import type { KitPins } from './devkit.ts';
import { CliError } from './errors.ts';
import { DEFAULTS, PROJECT_FILE, loadProject, projectPaths, updateProject } from './project.ts';
import type { Project } from './project.ts';

/** Where the generated runtime installation config goes (inside the gitignored state dir). */
export const GENERATED_CONFIG: string = `${STATE_DIR}/local/eachform.local.json`;

/** Dev settings and where they came from. */
export interface DevSettings {
  readonly config: DevConfig;
  /** The file the settings came from (for messages). */
  readonly file: string;
  /** `eachform.json`, or the deprecated `eachform.dev.json`. */
  readonly source: 'project' | 'legacy';
  readonly project: Project | undefined;
  /** Set when the runtime config is generated from the contract export (no `dev.config`). */
  readonly generate?: {
    readonly appId: string;
    readonly environment: string;
    readonly contract: string;
    readonly tenant: string | undefined;
  };
}

/** The deprecation note for `eachform.dev.json`. */
export function legacyNote(appDir: string): string {
  return `note: ${DEV_CONFIG} is deprecated and is read for one more release; move its settings into ${PROJECT_FILE} under "dev" (kit, config, fixtures, runtimePort, pins) and "origin" (appOrigin), then delete it. In ${appDir}.`;
}

/** The dev kit: `dev.kit`, `$EACHFORM_DEVKIT`, or `./eachform-devkit` when it holds a kit. */
export function findKit(
  appDir: string,
  configured: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (configured !== undefined) return configured;
  const candidates = [env['EACHFORM_DEVKIT'], 'eachform-devkit', '../eachform-devkit'].filter(
    (dir): dir is string => typeof dir === 'string' && dir !== '',
  );
  const found = candidates.find((dir) =>
    existsSync(join(isAbsolute(dir) ? dir : resolve(appDir, dir), DEVKIT_MANIFEST)),
  );
  if (found === undefined) {
    throw new CliError(`no dev kit found (looked for ${candidates.join(', ')})`, {
      code: 'EF0401',
    });
  }
  return found;
}

/**
 * Reads the dev settings of the app in `appDir`: `eachform.json` (at or above it), else
 * `eachform.dev.json` in it. `kit` (the `--kit` flag) wins over `dev.kit` and the search.
 *
 * @throws {CliError} without either, or for invalid settings
 */
export async function readDevSettings(
  appDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  kit?: string,
): Promise<DevSettings> {
  const project = loadProject(appDir);
  if (project === undefined) {
    const path = join(appDir, DEV_CONFIG);
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch {
      throw new CliError(`no ${PROJECT_FILE} in ${appDir} (or above it)`, { code: 'EF0201' });
    }
    return { config: parseDevConfig(text, path), file: path, source: 'legacy', project };
  }
  const { file, root } = project;
  const dev = file.dev ?? {};
  const generated = dev.config === undefined;
  const raw = {
    kit: findKit(root, kit ?? dev.kit, env),
    config: dev.config ?? GENERATED_CONFIG,
    fixtures: dev.fixtures ?? [],
    runtimePort: dev.runtimePort ?? DEFAULTS.runtimePort,
    appOrigin: file.origin ?? 'http://localhost:3000',
    ...(dev.pins === undefined ? {} : { pins: dev.pins }),
  };
  // The same checks as eachform.dev.json (ports, origin, pins).
  const config = parseDevConfig(JSON.stringify(raw), `${project.path} "dev"`);
  if (!generated) return { config, file: project.path, source: 'project', project };
  if (file.app === undefined || file.environment === undefined) {
    throw new CliError(`${project.path} names no app or environment`, { code: 'EF0161' });
  }
  return {
    config,
    file: project.path,
    source: 'project',
    project,
    generate: {
      appId: file.app,
      environment: file.environment,
      contract: projectPaths(project).contract,
      tenant: dev.tenant,
    },
  };
}

/**
 * Writes the generated runtime installation config: the exported contract and, for each kit
 * fixture, its bundle installed for the dev tenant.
 */
export async function writeGeneratedConfig(appDir: string, settings: DevSettings): Promise<void> {
  const generate = settings.generate;
  if (generate === undefined) return;
  let contract: string;
  try {
    contract = await readFile(generate.contract, 'utf8');
  } catch {
    throw new CliError(`no contract export at ${generate.contract}`, {
      code: 'EF0150',
      fix: 'Run `eachform contracts sync` (or `eachform check`) to export it; `eachform dev` does it first.',
    });
  }
  const dir = join(appDir, STATE_DIR, 'local');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'contract.json'), contract);
  const fixtures = settings.config.fixtures;
  const local = {
    protocol: 1,
    appId: generate.appId,
    environment: generate.environment,
    generation: 1,
    contract: 'contract.json',
    features: Object.fromEntries(fixtures.map((id) => [id, { bundle: `features/${id}` }])),
    installations:
      generate.tenant === undefined
        ? []
        : fixtures.map((id) => ({ tenantId: generate.tenant, feature: id, grants: [] })),
  };
  await writeFile(join(dir, 'eachform.local.json'), `${JSON.stringify(local, null, 2)}\n`);
}

/** Records kit pins where the settings came from. Returns the file written. */
export async function writeDevPins(
  settings: DevSettings,
  appDir: string,
  pins: KitPins,
): Promise<string> {
  if (settings.source === 'legacy' || settings.project === undefined) {
    return writeLegacyPins(appDir, pins);
  }
  const dev = settings.project.file.dev ?? {};
  return updateProject(settings.project.root, { dev: { ...dev, pins } });
}
