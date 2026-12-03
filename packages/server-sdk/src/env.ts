import { AdaptiveConfigError } from './errors.ts';
import type { RuntimeConfig } from './runtime-client.ts';

/** The environment variables {@link runtimeFromEnv} reads. */
export const RUNTIME_ENV = {
  url: 'ADAPTIVE_RUNTIME_URL',
  keyId: 'ADAPTIVE_RUNTIME_KEY_ID',
  secret: 'ADAPTIVE_RUNTIME_SECRET',
} as const;

/**
 * The runtime connection from `ADAPTIVE_RUNTIME_URL`, `ADAPTIVE_RUNTIME_KEY_ID` and
 * `ADAPTIVE_RUNTIME_SECRET`, or `undefined` when none is set (a build, or a script that only
 * exports the contract). Logs nothing at import or construction: without a runtime, the SDK warns
 * once, at the first guard or slot request that needs one (and every such call fails closed).
 *
 * @throws {AdaptiveConfigError} when only some of the variables are set
 */
export function runtimeFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): RuntimeConfig | undefined {
  const url = env[RUNTIME_ENV.url];
  const keyId = env[RUNTIME_ENV.keyId];
  const secret = env[RUNTIME_ENV.secret];
  const set = [url, keyId, secret].filter((value) => value !== undefined && value !== '');
  if (set.length === 0) return undefined;
  if (!url || !keyId || !secret) {
    const missing = Object.entries(RUNTIME_ENV)
      .filter(([, name]) => !env[name])
      .map(([, name]) => name);
    throw new AdaptiveConfigError(
      `runtime settings are incomplete: set ${missing.join(' and ')} too, or none of them`,
    );
  }
  return { url, keyId, secret };
}
