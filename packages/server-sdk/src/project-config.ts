/**
 * `projectConfig()`: the server options an app gets from its project file (`eachform.json`, written
 * by `eachform init` and `eachform link`) and its environment, so the generated server module
 * needs no ids or URLs of its own:
 *
 * ```ts
 * export const eachform = createEachformServer({ ...projectConfig(), resolveUser, studio });
 * ```
 *
 * The project file is committed and holds no secret. Every value it gives can be overridden per
 * deployment: `EACHFORM_APP`, `EACHFORM_ENVIRONMENT` and `APP_ORIGIN` win over the file, so a
 * production deployment linked to `development` in the file still runs as `production`. The
 * runtime connection, the installation index and the guard fleet come from their usual variables
 * (`runtimeFromEnv`, `installationIndexFromEnv`, `guardFleetFromEnv`).
 */

import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { runtimeFromEnv } from './env.ts';
import { EachformConfigError } from './errors.ts';
import { guardFleetFromEnv } from './guard-fleet.ts';
import type { GuardFleetConfig } from './guard-fleet.ts';
import { installationIndexFromEnv } from './installation-index.ts';
import type { InstallationIndexOptions } from './installation-index.ts';
import type { RuntimeConfig } from './runtime-client.ts';
import type { SlotRouteOptions } from './slot-handler.ts';

/** The project file's name, at the app's root. */
export const PROJECT_FILE = 'eachform.json';

/** The environment variables {@link projectConfig} reads besides the runtime's. */
export const PROJECT_ENV = {
  /** Path of the project file, when it is not `eachform.json` in the working directory. */
  file: 'EACHFORM_PROJECT',
  app: 'EACHFORM_APP',
  environment: 'EACHFORM_ENVIRONMENT',
  /** The app's public origin, exactly as browsers send `Origin`. */
  origin: 'APP_ORIGIN',
} as const;

/** Options of {@link projectConfig} (all optional; tests and unusual layouts set them). */
export interface ProjectConfigOptions {
  /** Directory the project file is looked up in. Default: the working directory. */
  readonly cwd?: string;
  /** The project file. Default: `$EACHFORM_PROJECT`, else `<cwd>/eachform.json`. */
  readonly file?: string;
  /** Environment variables. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** What {@link projectConfig} returns: spread it into `createEachformServer`. */
export interface ProjectServerOptions {
  readonly appId: string;
  readonly environment: string;
  readonly runtime: RuntimeConfig | undefined;
  readonly slotRoute: SlotRouteOptions;
  readonly installationIndex: InstallationIndexOptions | undefined;
  readonly guardFleet: GuardFleetConfig | undefined;
}

/** The project file's settings the server reads. */
interface ProjectFields {
  readonly app?: string;
  readonly environment?: string;
  readonly origin?: string;
}

function readProjectFile(path: string): ProjectFields | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw new EachformConfigError(`cannot read the project file ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EachformConfigError(`the project file ${path} is not valid JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new EachformConfigError(`the project file ${path} must be a JSON object`);
  }
  const fields: Record<string, string> = {};
  for (const key of ['app', 'environment', 'origin'] as const) {
    const value: unknown = Reflect.get(parsed, key);
    if (value === undefined) continue;
    if (typeof value !== 'string' || value === '') {
      throw new EachformConfigError(`the project file ${path}: "${key}" must be a string`);
    }
    fields[key] = value;
  }
  return fields;
}

/**
 * Server options from `eachform.json` and the environment: `appId`, `environment`, the slot
 * route's allowed origin, and the runtime, installation index and guard fleet settings.
 *
 * @throws {EachformConfigError} when the file is unreadable or invalid, when no app or
 *   environment is known (neither in the file nor in the environment), or when the origin is not
 *   an origin
 */
export function projectConfig(options: ProjectConfigOptions = {}): ProjectServerOptions {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const named = options.file ?? (env[PROJECT_ENV.file] || undefined);
  // The file is read at run time from the working directory, never bundled: the comments keep
  // Next.js (Turbopack) from tracing the whole project into the server output because of it.
  const path =
    named === undefined
      ? join(/* turbopackIgnore: true */ cwd, PROJECT_FILE)
      : isAbsolute(named)
        ? named
        : join(/* turbopackIgnore: true */ cwd, named);
  const file = readProjectFile(path);
  const appId = env[PROJECT_ENV.app] || file?.app;
  const environment = env[PROJECT_ENV.environment] || file?.environment;
  if (!appId || !environment) {
    const where =
      file === undefined ? `there is no ${path}` : `${path} names no app or environment`;
    throw new EachformConfigError(
      `Eachform does not know which app this is: ${where}. Run \`npx eachform link\` (it writes the app and environment into ${PROJECT_FILE}), or set ${PROJECT_ENV.app} and ${PROJECT_ENV.environment}.`,
    );
  }
  const origin = env[PROJECT_ENV.origin] || file?.origin;
  if (origin !== undefined) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(origin);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined || parsed.origin !== origin) {
      throw new EachformConfigError(
        `the app origin ${JSON.stringify(origin)} is not an origin (scheme://host[:port], no path); set ${PROJECT_ENV.origin} or "origin" in ${PROJECT_FILE}`,
      );
    }
  }
  return {
    appId,
    environment,
    runtime: runtimeFromEnv(env),
    slotRoute: origin === undefined ? {} : { allowedOrigins: [origin] },
    installationIndex: installationIndexFromEnv(env),
    guardFleet: guardFleetFromEnv(env),
  };
}
