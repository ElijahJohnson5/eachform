// Rewrites the `expected` index of every case in protocol/fixtures/installations/index-for.json
// with this implementation's `installationIndexFor` (Rust asserts the same vectors
// independently, crates/protocol/tests/installations.rs), and the `two-tenants` case's index into
// protocol/fixtures/valid/installation-index/two-tenants.json, which equals it.
//
//   node packages/protocol/scripts/index-vectors.ts && node packages/protocol/scripts/fixture-digests.ts

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { installationIndexFor, validateValue } from '../src/index.ts';
import type { FeatureManifest } from '../src/index.ts';

const fixtures = resolve(import.meta.dirname, '../../../protocol/fixtures');
const path = join(fixtures, 'installations/index-for.json');
const vectors: {
  cases: {
    name: string;
    snapshot: unknown;
    manifests: Record<string, unknown>;
    expected: unknown;
  }[];
} = JSON.parse(readFileSync(path, 'utf8'));

for (const vector of vectors.cases) {
  validateValue('installation-snapshot', vector.snapshot);
  const manifests = new Map<string, FeatureManifest>();
  for (const [digest, manifest] of Object.entries(vector.manifests)) {
    validateValue('feature-manifest', manifest);
    manifests.set(digest, manifest);
  }
  vector.expected = installationIndexFor(vector.snapshot, manifests);
  if (vector.name === 'two-tenants') {
    writeFileSync(
      join(fixtures, 'valid/installation-index/two-tenants.json'),
      `${JSON.stringify(vector.expected, null, 2)}\n`,
    );
  }
}
writeFileSync(path, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`rewrote ${vectors.cases.length} index vectors`);
