// Operator step: pins eachform/eachform.local.json to the exact contract and feature manifests it
// names (`contractDigest`, `manifestDigest`), so the runtime refuses swapped files. Uses only the
// public @eachform/protocol entry point.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { digestJson, parseDocument } from '@eachform/protocol';

const file = process.argv[2] ?? 'eachform/eachform.local.json';
const dir = dirname(file);
const config = parseDocument('local-installation-config', await readFile(file));
const contract = parseDocument('contract-bundle', await readFile(join(dir, config.contract)));
const features = Object.fromEntries(
  await Promise.all(
    Object.entries(config.features).map(async ([id, feature]) => {
      if (feature === undefined) throw new Error(`feature ${id} has no source`);
      const path = join(dir, feature.bundle, 'manifest.json');
      const manifest = parseDocument('feature-manifest', await readFile(path));
      return [id, { ...feature, manifestDigest: digestJson(manifest) }] as const;
    }),
  ),
);
const pinned = { ...config, contractDigest: digestJson(contract), features };
parseDocument('local-installation-config', JSON.stringify(pinned));
await writeFile(file, `${JSON.stringify(pinned, null, 2)}\n`);
console.log(`${pinned.contractDigest}  contract`);
for (const [id, feature] of Object.entries(features))
  console.log(`${feature.manifestDigest}  ${id}`);
