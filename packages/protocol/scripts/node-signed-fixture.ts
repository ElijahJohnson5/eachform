// Adds a Node-signed (OpenSSL 3.5) envelope to the shared signature vectors, so the Rust tests
// prove that what Node signs, Rust verifies (the Rust-signed vectors prove the other direction).
//
//   node packages/protocol/scripts/node-signed-fixture.ts
//
// The test root key (valid/signing-key/test-root.json, a public test seed) certifies a fresh
// Node-generated online key, which signs the two-tenants snapshot. Node signs hedged, so every
// run writes different bytes: run it only when the Node-signed case must change, then
// `mise run fmt`. crates/protocol/tests/signatures.rs keeps committed `signedBy: node` cases.

import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { digestJson, parseDocument } from '../src/index.ts';
import { certify, generateSigningKey, signEnvelope, signerFromKeyFile } from '../src/signature.ts';

const fixtures = resolve(import.meta.dirname, '../../../protocol/fixtures');
const read = (path: string): string => readFileSync(join(fixtures, path), 'utf8');

const root = signerFromKeyFile(
  parseDocument('signing-key', read('valid/signing-key/test-root.json')),
);
const onlineFile = generateSigningKey('online-node');
const online = signerFromKeyFile(onlineFile);
const certificate = certify(
  {
    protocol: 1,
    keyId: online.keyId,
    alg: 'slh-dsa-sha2-128s',
    publicKey: onlineFile.publicKey,
    purposes: ['snapshot'],
    notBefore: '2026-12-01T00:00:00Z',
    notAfter: '2027-03-01T00:00:00Z',
    issuer: root.keyId,
  },
  root,
);
const snapshot = parseDocument(
  'installation-snapshot',
  read('valid/installation-snapshot/two-tenants.json'),
);
const envelope = signEnvelope('eachform/installation-snapshot', snapshot, online, certificate);
const file = 'envelopes/node-snapshot.json';
writeFileSync(join(fixtures, 'signatures', file), `${JSON.stringify(envelope, null, 2)}\n`);

interface Vectors {
  cases: Record<string, unknown>[];
}
const vectorsPath = join(fixtures, 'signatures/vectors.json');
const vectors: Vectors = JSON.parse(readFileSync(vectorsPath, 'utf8'));
vectors.cases = vectors.cases.filter((c) => c['signedBy'] !== 'node');
vectors.cases.push({
  name: 'node-snapshot',
  comment:
    'Signed by Node 26 (OpenSSL 3.5, hedged): root-2026a certifies a Node-generated online key for snapshots.',
  envelope: file,
  payloadType: 'eachform/installation-snapshot',
  trustRoot: 'default',
  valid: {
    objectDigest: digestJson(envelope.payload),
    envelopeDigest: digestJson(envelope),
    keyId: online.keyId,
  },
  signedBy: 'node',
});
writeFileSync(vectorsPath, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`wrote signatures/${file}`);
