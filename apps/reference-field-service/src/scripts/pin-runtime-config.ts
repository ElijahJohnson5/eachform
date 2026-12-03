// Pins an assembled runtime config to the files it names (protocol "Local installation config"):
//   node src/scripts/pin-runtime-config.ts <dir>/adaptive.local.json
// sets `contractDigest` to the digest of the contract it names and `manifestDigest` of every
// feature to the digest of `<bundle>/manifest.json` (RFC 8785 canonical JSON, so formatting
// doesn't matter). The runtime then refuses to load a contract or manifest that was swapped after
// this step. `mise run refapp:runtime-config` runs it on target/refapp-runtime after copying the
// app's config, contract and the freshly built bundle (whose guard digest changes every build, so
// the pins can't be committed). Phase 3 replaces this with signed snapshots from the control plane.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { digestJson, parseDocument } from '@adaptive/protocol';
import type { LocalFeatureSource, LocalInstallationConfig } from '@adaptive/protocol';

const file = process.argv[2];
if (file === undefined) throw new Error('usage: pin-runtime-config.ts <adaptive.local.json>');
const dir = dirname(file);
const config = parseDocument('local-installation-config', await readFile(file));

const contract = parseDocument('contract-bundle', await readFile(join(dir, config.contract)));
const features: Record<string, LocalFeatureSource> = Object.fromEntries(
  await Promise.all(
    Object.entries(config.features).flatMap(([id, feature]) =>
      feature === undefined
        ? []
        : [
            (async (): Promise<[string, LocalFeatureSource]> => {
              const path = join(dir, feature.bundle, 'manifest.json');
              const manifest = parseDocument('feature-manifest', await readFile(path));
              return [id, { ...feature, manifestDigest: digestJson(manifest) }];
            })(),
          ],
    ),
  ),
);
const pinned: LocalInstallationConfig = {
  ...config,
  contractDigest: digestJson(contract),
  features,
};
// Validated again: a pin is only useful on a config the runtime will accept.
parseDocument('local-installation-config', JSON.stringify(pinned));
await writeFile(file, `${JSON.stringify(pinned, null, 2)}\n`);
console.log(`${pinned.contractDigest}  contract`);
for (const [id, feature] of Object.entries(features))
  console.log(`${feature.manifestDigest}  ${id}`);
