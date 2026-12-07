/**
 * `@eachform/authoring/serve`: the authoring engine as a process beside a host that is not
 * TypeScript (ADR-0044, console dogfood plan D3). `eachform authoring serve` runs
 * {@link serveAuthoring}; a host SDK's Studio relay calls it over loopback with the runtime's
 * HMAC scheme (`routes.ts` lists the API). The engine is the same `createAuthoringEngine` a TS
 * host runs in process, configured from the same environment.
 */

import { adapterFromEnv } from '../adapter-env.ts';
import { createAuthoringEngine } from '../engine.ts';
import { AUTHORING_ENV, serveSettings } from './config.ts';
import type { Environment, ServeFlags } from './config.ts';
import { startAuthoringServer } from './server.ts';
import type { AuthoringServer } from './server.ts';
import { createUsageMeter } from './turns.ts';

export { AUTHORING_ENV, DEFAULT_LISTEN, isLoopback, parseListen, serveSettings } from './config.ts';
export type { Environment, ServeFlags, ServeSettings } from './config.ts';
export { ENGINE_PROTOCOL } from './routes.ts';
export { MAX_REQUEST_BYTES, startAuthoringServer } from './server.ts';
export type { AuthoringServer, AuthoringServerOptions } from './server.ts';
export { createUsageMeter } from './turns.ts';
export type { UsageMeter } from './turns.ts';

/** What the engine drafts against: the host's exports, and optionally provider plans and fixtures. */
export interface ServeInputs {
  readonly catalog: unknown;
  readonly contract: unknown;
  readonly plans?: readonly unknown[];
  readonly fixtures?: readonly unknown[];
}

/**
 * Starts the engine process from `env` (keys, address, limits, model) and `inputs`. Throws a
 * `TypeError` naming what is missing (never a value) when the settings or the model
 * configuration are incomplete, or the catalog, contract, a plan or a fixture is invalid.
 */
export async function serveAuthoring(
  env: Environment,
  inputs: ServeInputs,
  options: {
    readonly flags?: ServeFlags;
    readonly log?: (event: string, fields: Readonly<Record<string, string | number>>) => void;
  } = {},
): Promise<AuthoringServer> {
  const settings = serveSettings(env, options.flags);
  const meter = createUsageMeter();
  const adapter = adapterFromEnv(env, meter.onUsage);
  if (!adapter) throw new TypeError('EACHFORM_AUTHORING_MODEL is not set: no model to run');
  const mode = env[AUTHORING_ENV.mode];
  if (mode !== undefined && mode !== '' && mode !== 'tools' && mode !== 'single-shot') {
    throw new TypeError(`${AUTHORING_ENV.mode} must be \`tools\` or \`single-shot\``);
  }
  const provider = env[AUTHORING_ENV.provider];
  const engine = createAuthoringEngine({
    catalog: inputs.catalog,
    contract: inputs.contract,
    plans: inputs.plans ?? [],
    fixtures: inputs.fixtures ?? [],
    adapter,
    maxToolCalls: settings.maxToolCalls,
    ...(mode === 'tools' || mode === 'single-shot' ? { mode } : {}),
    ...(provider ? { provider } : {}),
    ...(options.log === undefined ? {} : { log: options.log }),
  });
  return startAuthoringServer({
    engine,
    keys: settings.keys,
    host: settings.host,
    port: settings.port,
    allowRemote: settings.allowRemote,
    maxTurns: settings.maxTurns,
    maxTurnTokens: settings.maxTurnTokens,
    meter,
    ...(options.log === undefined ? {} : { log: options.log }),
  });
}
