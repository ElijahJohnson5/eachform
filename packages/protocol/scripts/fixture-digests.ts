// Records the RFC 8785 sha256 digest of every valid fixture in protocol/fixtures/expectations.json.
//
//   node packages/protocol/scripts/fixture-digests.ts
//
// Run it after adding or editing a valid fixture, then format with `mise run fmt`. The digests
// are computed by this TS implementation and verified independently by the Rust conformance tests
// (crates/protocol/tests/conformance.rs), so a mismatch between the languages fails CI. Invalid
// fixtures' stages are authored by hand; this script only refuses to run if one is missing.

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DOCUMENT_NAMES, digestJson, parseDocument } from '../src/index.ts';
import type { DocumentName } from '../src/index.ts';

const fixturesDir = resolve(import.meta.dirname, '../../../protocol/fixtures');
const expectationsPath = join(fixturesDir, 'expectations.json');

interface Expectations {
  $comment: string;
  valid: Record<string, { digest: string }>;
  invalid: Record<string, { stage: string; reason: string }>;
}

function isDocumentName(name: string): name is DocumentName {
  return DOCUMENT_NAMES.some((known) => known === name);
}

function fixtures(kind: 'valid' | 'invalid'): [DocumentName, string][] {
  const out: [DocumentName, string][] = [];
  for (const doc of readdirSync(join(fixturesDir, kind)).toSorted()) {
    if (!isDocumentName(doc)) throw new Error(`${kind}/${doc}: not a document name`);
    for (const file of readdirSync(join(fixturesDir, kind, doc)).toSorted()) {
      out.push([doc, `${kind}/${doc}/${file}`]);
    }
  }
  return out;
}

const expectations: Expectations = JSON.parse(readFileSync(expectationsPath, 'utf8'));
const valid: Expectations['valid'] = {};
for (const [doc, path] of fixtures('valid')) {
  const value = parseDocument(doc, readFileSync(join(fixturesDir, path)));
  valid[path] = { digest: digestJson(value) };
}
const missing = fixtures('invalid')
  .map(([, path]) => path)
  .filter((path) => !Object.hasOwn(expectations.invalid, path));
if (missing.length > 0) {
  throw new Error(`invalid fixtures without an expected stage: ${missing.join(', ')}`);
}
expectations.valid = valid;
writeFileSync(expectationsPath, `${JSON.stringify(expectations, null, 2)}\n`);
console.log(`recorded ${Object.keys(valid).length} digests in protocol/fixtures/expectations.json`);
