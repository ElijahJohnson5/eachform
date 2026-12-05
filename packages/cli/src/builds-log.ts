/**
 * The builds `eachform ship` made from this checkout, in `.eachform/builds.json` (gitignored), so
 * `status <feature>` and `templates offer <feature>` find the latest build without a copied id.
 * The management API has no list of builds; this file is a convenience, never trusted: every
 * command fetches the build from the control plane before acting on it.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeFileAtomic } from './dev-config.ts';
import { STATE_DIR } from './dev-state.ts';

const FILE = 'builds.json';
const KEEP = 50;

/** One build `ship` made. */
export interface LoggedBuild {
  readonly feature: string;
  readonly app: string;
  readonly environment: string;
  readonly buildId: string;
  readonly artifactDigest: string;
  readonly version?: string;
  readonly at: string;
}

function isLogged(value: unknown): value is LoggedBuild {
  if (typeof value !== 'object' || value === null) return false;
  return ['feature', 'app', 'environment', 'buildId', 'artifactDigest', 'at'].every(
    (key) => typeof Reflect.get(value, key) === 'string',
  );
}

/** The logged builds, newest first (empty when the file is missing or unreadable). */
export function loggedBuilds(root: string): readonly LoggedBuild[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, STATE_DIR, FILE), 'utf8'));
    const builds: unknown =
      typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'builds') : undefined;
    return Array.isArray(builds) ? builds.filter(isLogged) : [];
  } catch {
    return [];
  }
}

/** The newest logged build of `feature` in `app`/`environment`. */
export function latestBuild(
  root: string,
  app: string,
  environment: string,
  feature: string,
): LoggedBuild | undefined {
  return loggedBuilds(root).find(
    (build) => build.feature === feature && build.app === app && build.environment === environment,
  );
}

/** Records a build (newest first, the last {@link KEEP}). */
export function logBuild(root: string, build: LoggedBuild): void {
  const others = loggedBuilds(root).filter((logged) => logged.buildId !== build.buildId);
  mkdirSync(join(root, STATE_DIR), { recursive: true, mode: 0o700 });
  writeFileAtomic(
    join(root, STATE_DIR, FILE),
    `${JSON.stringify({ builds: [build, ...others].slice(0, KEEP) }, null, 2)}\n`,
    0o600,
  );
}
