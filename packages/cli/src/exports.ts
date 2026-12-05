/**
 * The committed contract and catalog exports (`exports` in `eachform.json`) against what the
 * server module registers now: compared as canonical JSON (RFC 8785, so formatting does not
 * matter) and written the way `eachform.writeContract`/`writeCatalog` write them.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { canonicalize, digestJson } from '@eachform/protocol';

import type { ProbeExport } from './probe.ts';

export type ExportState = 'same' | 'differs' | 'missing' | 'invalid';

/** The committed file's JSON, or a reason it has none. */
export function readExport(path: string): { readonly value: unknown } | ExportState {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return 'missing';
  }
  try {
    return { value: JSON.parse(text) };
  } catch {
    return 'invalid';
  }
}

/** How the committed file at `path` compares with `exported`. */
export function compareExport(path: string, exported: ProbeExport): ExportState {
  const committed = readExport(path);
  if (typeof committed === 'string') return committed;
  return digestJson(committed.value) === digestJson(exported.document) ? 'same' : 'differs';
}

/** Writes `exported` to `path` as pretty canonical JSON. Returns whether the file changed. */
export function writeExport(path: string, exported: ProbeExport): boolean {
  if (compareExport(path, exported) === 'same') return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `${JSON.stringify(JSON.parse(canonicalize(exported.document)), null, 2)}\n`,
    'utf8',
  );
  return true;
}
