/**
 * The committed Capability Catalog file (M2 slice 3, ADR-0015): writing it in canonical member
 * order and the CI drift check against the registrations.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { canonicalize } from '@eachform/protocol';

import type { ExportedCatalog } from './catalog.ts';

/** Writes the catalog as pretty JSON in canonical member order (the digest is canonical). */
export async function writeCatalogFile(catalog: ExportedCatalog, filePath: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const pretty = `${JSON.stringify(JSON.parse(catalog.canonicalJson), null, 2)}\n`;
  await writeFile(filePath, pretty, 'utf8');
}

/** Result of {@link checkCatalogFile}. */
export interface CatalogCheck {
  readonly upToDate: boolean;
  readonly digest: string;
  readonly problem?: 'missing' | 'unreadable' | 'different';
}

/** Compares a committed catalog file with `catalog` as canonical JSON (a CI drift check). */
export async function checkCatalogFile(
  catalog: ExportedCatalog,
  filePath: string,
): Promise<CatalogCheck> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch {
    return { upToDate: false, digest: catalog.digest, problem: 'missing' };
  }
  let committed: string;
  try {
    committed = canonicalize(JSON.parse(text));
  } catch {
    return { upToDate: false, digest: catalog.digest, problem: 'unreadable' };
  }
  return committed === catalog.canonicalJson
    ? { upToDate: true, digest: catalog.digest }
    : { upToDate: false, digest: catalog.digest, problem: 'different' };
}
