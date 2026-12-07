/**
 * Settings of the authoring engine process (`eachform authoring serve`, ADR-0044): where it
 * listens, the keys the host relay signs with, and the per-turn limits. Everything comes from the
 * environment (as the runtime's keys do), with command-line flags on top; nothing here is ever
 * logged with its value.
 *
 * | Variable                             | Meaning                                                      |
 * | ------------------------------------ | ------------------------------------------------------------ |
 * | `EACHFORM_AUTHORING_KEYS`            | `id:hexsecret[,id:hexsecret]`, as `EACHFORM_RUNTIME_KEYS`    |
 * | `EACHFORM_AUTHORING_LISTEN`          | `host:port`, default `127.0.0.1:8790` (loopback only)        |
 * | `EACHFORM_AUTHORING_ALLOW_REMOTE`    | `1`: also bind a non-loopback address (plain HTTP)           |
 * | `EACHFORM_AUTHORING_MAX_TOOL_CALLS`  | Tool calls per turn, 1 to 12 (default 12, E3)                |
 * | `EACHFORM_AUTHORING_MAX_TURN_TOKENS` | Model tokens (input + output) per turn (default 400,000)     |
 * | `EACHFORM_AUTHORING_MAX_TURNS`       | Turns running at once (default 32)                           |
 *
 * The model itself is configured exactly as in a TypeScript host (`adapter-env.ts`:
 * `EACHFORM_AUTHORING_MODEL`, `EACHFORM_AUTHORING_SCRIPT`, `ANTHROPIC_API_KEY`, …).
 */

import { RUNTIME_KEYS_ENV, SigningError, parseRuntimeKeys } from '@eachform/protocol/signing';

import { MAX_TOOL_CALLS } from '../tool-loop.ts';

export const AUTHORING_ENV = {
  keys: 'EACHFORM_AUTHORING_KEYS',
  listen: 'EACHFORM_AUTHORING_LISTEN',
  allowRemote: 'EACHFORM_AUTHORING_ALLOW_REMOTE',
  maxToolCalls: 'EACHFORM_AUTHORING_MAX_TOOL_CALLS',
  maxTurnTokens: 'EACHFORM_AUTHORING_MAX_TURN_TOKENS',
  maxTurns: 'EACHFORM_AUTHORING_MAX_TURNS',
  mode: 'EACHFORM_AUTHORING_MODE',
  provider: 'EACHFORM_AUTHORING_PROVIDER',
} as const;

export const DEFAULT_LISTEN = '127.0.0.1:8790';
export const DEFAULT_MAX_TURN_TOKENS = 400_000;
export const DEFAULT_MAX_TURNS = 32;
/** How long one turn may run, model calls included (the relay's own deadline, E3). */
export const TURN_TIMEOUT_MS = 180_000;

export interface ServeSettings {
  readonly keys: ReadonlyMap<string, Uint8Array>;
  readonly host: string;
  readonly port: number;
  readonly allowRemote: boolean;
  readonly maxToolCalls: number;
  readonly maxTurnTokens: number;
  readonly maxTurns: number;
}

export type Environment = Readonly<Record<string, string | undefined>>;

/** Command-line values that take precedence over the environment. */
export interface ServeFlags {
  readonly listen?: string;
  readonly allowRemote?: boolean;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** Whether `host` is a loopback address this process may bind without `allowRemote`. */
export function isLoopback(host: string): boolean {
  return LOOPBACK.has(host) || /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/u.test(host);
}

/** `host:port` (`[::1]:8790` for IPv6; port `0`: any free port). */
export function parseListen(value: string): { host: string; port: number } {
  const match = /^(?:\[([0-9a-fA-F:]+)\]|([A-Za-z0-9.-]+)):([0-9]{1,5})$/u.exec(value);
  const port = Number(match?.[3]);
  const host = match?.[1] ?? match?.[2];
  if (!host || !Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new TypeError(`${AUTHORING_ENV.listen} must be host:port`);
  }
  return { host, port };
}

function bounded(env: Environment, name: string, fallback: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!/^[1-9][0-9]{0,9}$/u.test(raw) || value > max) {
    throw new TypeError(`${name} must be an integer from 1 to ${max}`);
  }
  return value;
}

/**
 * The process's settings. Throws a `TypeError` naming the variable (never its value) for a
 * missing or malformed setting, and refuses a non-loopback address without `allowRemote`.
 */
export function serveSettings(env: Environment, flags: ServeFlags = {}): ServeSettings {
  const rawKeys = env[AUTHORING_ENV.keys];
  if (!rawKeys) throw new TypeError(`${AUTHORING_ENV.keys} is not set (id:hexsecret)`);
  let keys: Map<string, Uint8Array>;
  try {
    keys = parseRuntimeKeys(rawKeys);
  } catch (error) {
    if (error instanceof SigningError) {
      throw new TypeError(
        `${AUTHORING_ENV.keys} is malformed (the ${RUNTIME_KEYS_ENV} format: id:hexsecret, 32+ bytes)`,
        { cause: error },
      );
    }
    throw error;
  }
  const { host, port } = parseListen(flags.listen ?? env[AUTHORING_ENV.listen] ?? DEFAULT_LISTEN);
  const allowRemote = flags.allowRemote === true || env[AUTHORING_ENV.allowRemote] === '1';
  if (!isLoopback(host) && !allowRemote) {
    throw new TypeError(
      `refusing to listen on ${host}: not a loopback address (set ${AUTHORING_ENV.allowRemote}=1 or --allow-remote to allow it)`,
    );
  }
  return {
    keys,
    host: host === 'localhost' ? '127.0.0.1' : host,
    port,
    allowRemote,
    maxToolCalls: bounded(env, AUTHORING_ENV.maxToolCalls, MAX_TOOL_CALLS, MAX_TOOL_CALLS),
    maxTurnTokens: bounded(env, AUTHORING_ENV.maxTurnTokens, DEFAULT_MAX_TURN_TOKENS, 10_000_000),
    maxTurns: bounded(env, AUTHORING_ENV.maxTurns, DEFAULT_MAX_TURNS, 1024),
  };
}
