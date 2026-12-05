/** Parsed command-line flags and the checks shared by commands. */

import type { ParseArgsConfig } from 'node:util';

import { check } from './commands.ts';
import { UsageError } from './errors.ts';

export type Options = NonNullable<ParseArgsConfig['options']>;

export interface CommandSpec {
  readonly positionals: readonly string[];
  /** Positionals that may follow the required ones. */
  readonly optional?: readonly string[];
  readonly options: Options;
  /** Whether it calls the API (and so needs settings). */
  readonly api: boolean;
}

export const API_OPTIONS: Options = {
  'api-url': { type: 'string' },
  'ca-file': { type: 'string' },
  'allow-plain-http': { type: 'boolean' },
  timeout: { type: 'string' },
  json: { type: 'boolean' },
};

export const APP_ENV: Options = {
  app: { type: 'string' },
  env: { type: 'string' },
};

/** Parsed flags: strings, booleans and string lists. */
export type Values = Readonly<
  Record<string, string | boolean | readonly (string | boolean)[] | undefined>
>;

export function stringFlag(values: Values, name: string): string | undefined {
  const value = values[name];
  return typeof value === 'string' ? value : undefined;
}

export function requiredFlag(values: Values, name: string): string {
  const value = stringFlag(values, name);
  if (value === undefined || value === '') {
    if (name === 'app' || name === 'env') {
      throw new UsageError(`--${name} is required: this directory is not linked to an app`, {
        code: 'EF0161',
        fix: `Run \`eachform link\` (it writes app and environment into eachform.json), or pass --${name}.`,
      });
    }
    throw new UsageError(`--${name} is required`);
  }
  return value;
}

/** Common flags of commands that ask before they change something. */
export const CONFIRM_OPTIONS: Options = { yes: { type: 'boolean' } };

export function listFlag(values: Values, name: string): readonly string[] {
  const value = values[name];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

export function seconds(values: Values, fallback: number): number {
  const text = stringFlag(values, 'timeout');
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!/^\d{1,6}$/u.test(text) || value < 1) {
    throw new UsageError('--timeout must be a whole number of seconds (1 to 999999)');
  }
  return value;
}

const RECORD_OPERATIONS = new Set(['read', 'list', 'create', 'update', 'transition']);

/** `--operations <collection>=<op>[,<op>]` flags as the API's `collectionOperations`. */
export function collectionOperations(flags: readonly string[]): Record<string, string[]> {
  const granted: Record<string, string[]> = {};
  for (const flag of flags) {
    const at = flag.indexOf('=');
    const collection = check.name(at < 0 ? flag : flag.slice(0, at), '--operations collection');
    const operations = at < 0 ? [] : flag.slice(at + 1).split(',');
    if (operations.length === 0 || !operations.every((op) => RECORD_OPERATIONS.has(op))) {
      throw new UsageError(
        '--operations must be <collection>=<op>[,<op>] with ops from read, list, create, update, transition',
      );
    }
    if (Object.hasOwn(granted, collection)) {
      throw new UsageError(`--operations names ${collection} twice`);
    }
    granted[collection] = [...new Set(operations)].toSorted();
  }
  return granted;
}
