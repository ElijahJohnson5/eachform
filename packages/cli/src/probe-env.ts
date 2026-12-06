/**
 * The app's environment files, which every probe of its server sees: the module probe passes
 * them to Node as `--env-file` (`probe.ts`), the command probe reads them the same way
 * (`probe-command.ts`). Later files override earlier ones; the CLI's own environment overrides
 * them all, as with `node --env-file`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

/** In the order they apply. */
export const ENV_FILES = [
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.eachform/dev.env',
] as const;

/** The environment files present in `root`, relative, in order. */
export function envFilesIn(root: string): string[] {
  return ENV_FILES.filter((file) => existsSync(join(root, file)));
}

/**
 * The variables of the files in `root`, parsed as Node parses `--env-file` (`util.parseEnv`);
 * a later file wins. An unreadable file is skipped, as a missing one is.
 */
export function readEnvFiles(root: string): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const file of envFilesIn(root)) {
    let text: string;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    for (const [name, value] of Object.entries(parseEnv(text))) {
      if (value !== undefined) merged[name] = value;
    }
  }
  return merged;
}
