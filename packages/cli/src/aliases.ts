/**
 * The old command names (ADR-0032): each still works for one release, does what it did, and
 * prints the new form on stderr. Pure renames (`suite push` → `suites push`, `evidence show` →
 * `evidence`, `dev up` → `dev`) run the new command; the lifecycle steps that `ship`, `contracts
 * sync`, `features` and `status` now combine keep their own behavior until they are removed.
 */

import type { Values } from './flags.ts';

type NewForm = (positionals: readonly string[], values: Values) => string;

const text = (values: Values, name: string, fallback: string): string => {
  const value = values[name];
  return typeof value === 'string' ? value : fallback;
};

/** Old name → its new form, from the arguments given. */
export const ALIASES: Readonly<Record<string, NewForm>> = {
  'contracts push': () => 'eachform contracts sync',
  'contracts activate': () => 'eachform contracts sync',
  'feature push': ([dir = '<dir>']) => `eachform ship ${dir}`,
  'build start': () => 'eachform ship <dir>',
  'build status': ([id = '<build-id>']) => `eachform status ${id}`,
  'release approve': () => 'eachform ship <dir> (it approves the build it made)',
  install: ([tenant = '<tenant>']) => `eachform ship <dir> --to ${tenant}`,
  'installations list': () => 'eachform features',
  'studio offer': ([id = '<build-id>']) => `eachform templates offer ${id}`,
  'suite push': ([file = '<suite.json>'], values) =>
    `eachform suites push ${file} --feature ${text(values, 'feature', '<id>')}`,
  'suite list': (_, values) => `eachform suites list --feature ${text(values, 'feature', '<id>')}`,
  'evidence show': ([id = '<build-id>']) => `eachform evidence ${id}`,
  'dev up': () => 'eachform dev',
  // `disable <tenant> <feature>` and `rollback <tenant> <feature>` (two positionals).
  'disable (tenant first)': ([tenant = '<tenant>', feature = '<feature>']) =>
    `eachform disable ${feature} --tenant ${tenant}`,
  'rollback (tenant first)': ([tenant = '<tenant>', feature = '<feature>']) =>
    `eachform rollback ${feature} --tenant ${tenant}`,
};

/** New names that run an old command's handler unchanged. */
export const RENAMED: Readonly<Record<string, string>> = {
  'suites push': 'suite push',
  'suites list': 'suite list',
  evidence: 'evidence show',
};

/** The alias key of an invocation, or undefined for a current command. */
export function aliasOf(name: string, positionals: readonly string[]): string | undefined {
  if ((name === 'disable' || name === 'rollback') && positionals.length === 2) {
    return `${name} (tenant first)`;
  }
  return Object.hasOwn(ALIASES, name) ? name : undefined;
}

/** The deprecation note for an old form, or undefined. */
export function deprecationNote(
  name: string,
  positionals: readonly string[],
  values: Values,
): string | undefined {
  const alias = aliasOf(name, positionals);
  const form = alias === undefined ? undefined : ALIASES[alias];
  if (form === undefined) return undefined;
  const old = name === 'disable' || name === 'rollback' ? `${name} <tenant> <feature>` : name;
  return `note: \`eachform ${old}\` is deprecated and goes away in the next release; use: ${form(positionals, values)}`;
}
