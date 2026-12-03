/**
 * Builds the installation-compliance feature bundle the runtime loads:
 *
 *   node scripts/bundle.ts [--out <dir>]     (default: <repo>/target/features/installation-compliance)
 *
 * Reads the authoring manifest `feature.json`, compiles each `logic` guard to WASM with the pinned
 * guest toolchain (`@adaptive/guest/build`), validates the `storage` document and each `ui` tree
 * (also against that storage, as the runtime will), and writes `<out>/` with `manifest.json` (a
 * protocol `feature-manifest`), `storage.json`, `ui/*.json` and `hooks/*.wasm`.
 *
 * Digests follow the protocol's `digest` definition: the RFC 8785 canonical JSON bytes for JSON
 * files (so reformatting a UI tree doesn't change its digest) and the raw bytes for everything
 * else. The runtime checks both forms (crates/runtime/src/installations).
 *
 * The bundle is a build output, not a committed file: extism-js modules are not bit-for-bit
 * reproducible (docs/phase0/sandbox.md, finding 5), so a committed manifest would carry a stale
 * WASM digest after every rebuild.
 */
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { buildGuard } from '@adaptive/guest/build';
import { checkTreeStorage, digestJson, parseDocument, validateValue } from '@adaptive/protocol';
import type { FeatureManifest, FeatureStorage, FileRef } from '@adaptive/protocol';

const FEATURE_DIR = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = resolve(FEATURE_DIR, '../../..');

interface AuthoringManifest extends Omit<FeatureManifest, 'ui' | 'logic' | 'storage'> {
  /** Slot name -> UI tree file, relative to the feature directory. */
  readonly ui: Readonly<Record<string, string>>;
  /** Hook name -> guard source (TypeScript), relative to the feature directory. */
  readonly logic: Readonly<Record<string, string>>;
  /** The `feature-storage` document (collections), relative to the feature directory. */
  readonly storage?: string;
}

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const source: AuthoringManifest = JSON.parse(
  await readFile(join(FEATURE_DIR, 'feature.json'), 'utf8'),
);
const outDir = resolve(values.out ?? join(REPO_ROOT, 'target/features', source.id));

await rm(outDir, { recursive: true, force: true });
await mkdir(join(outDir, 'ui'), { recursive: true });

// The collections the feature declares (its storage grant); none without a storage file.
let storage: { readonly document: FeatureStorage; readonly ref: FileRef } | undefined;
if (source.storage !== undefined) {
  const document = parseDocument(
    'feature-storage',
    await readFile(join(FEATURE_DIR, source.storage)),
  );
  const path = basename(source.storage);
  await copyFile(join(FEATURE_DIR, source.storage), join(outDir, path));
  storage = { document, ref: { path, digest: digestJson(document) } };
}

const ui: Record<string, FileRef> = Object.fromEntries(
  await Promise.all(
    Object.entries(source.ui).map(async ([slot, file]): Promise<[string, FileRef]> => {
      // limits -> parse -> schema -> semantic, as the runtime will check it.
      const tree = parseDocument('ui-tree', await readFile(join(FEATURE_DIR, file)));
      // Record sources and saving forms must fit the declared collections (check_tree_storage).
      const issues = checkTreeStorage(tree, storage?.document ?? { protocol: 1, collections: {} });
      if (issues.length > 0) {
        throw new Error(`${file} does not fit the feature's storage: ${JSON.stringify(issues)}`);
      }
      const path = `ui/${basename(file)}`;
      await copyFile(join(FEATURE_DIR, file), join(outDir, path));
      return [slot, { path, digest: digestJson(tree) }];
    }),
  ),
);

const logic: Record<string, FileRef> = {};
for (const [hook, file] of Object.entries(source.logic)) {
  const sourceFile = join(FEATURE_DIR, file);
  const path = `hooks/${basename(file, extname(file))}.wasm`;
  // oxlint-disable-next-line no-await-in-loop -- one guard; the compiler is CPU-heavy anyway
  const built = await buildGuard({
    source: sourceFile,
    root: dirname(sourceFile),
    outFile: join(outDir, path),
  });
  logic[hook] = { path, digest: built.digest };
}

const { storage: _storageSource, ...rest } = source;
const manifest: FeatureManifest = {
  ...rest,
  ui,
  logic,
  ...(storage ? { storage: storage.ref } : {}),
};
validateValue('feature-manifest', manifest);
await writeFile(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

process.stdout.write(`${digestJson(manifest)}  ${join(outDir, 'manifest.json')}\n`);
const files = [...(storage ? [storage.ref] : []), ...Object.values(ui), ...Object.values(logic)];
for (const file of files) {
  process.stdout.write(`${file.digest}  ${join(outDir, file.path)}\n`);
}
