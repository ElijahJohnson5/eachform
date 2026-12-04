// Signed envelopes: the shared vectors in protocol/fixtures/signatures/ (generated and also
// asserted by crates/protocol/tests/signatures.rs), the NIST ACVP sigVer subset against Node, and
// TS signing round trips.
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { base64urlDecode, base64urlEncode } from './encoding.ts';
import type { InstallationSnapshot, KeyCertificate, SignedEnvelope, TrustRoot } from './index.ts';
import { parseDocument, parseUtcSeconds } from './index.ts';
import {
  SignatureError,
  certify,
  generateSigningKey,
  parseTrustRoot,
  signEnvelope,
  signerFromKeyFile,
  verifyEnvelope,
  verifyEnvelopeValue,
  verifyFips205,
  verifySyncResponse,
} from './signature.ts';
import type { PayloadDocuments } from './signature.ts';

const fixtures = new URL('../../../protocol/fixtures/', import.meta.url);
const readText = (path: string): string => readFileSync(new URL(path, fixtures), 'utf8');

interface Case {
  readonly name: string;
  readonly envelope: string;
  readonly payloadType: keyof PayloadDocuments;
  readonly trustRoot: string;
  readonly now?: string;
  readonly valid?: { objectDigest: string; envelopeDigest: string; keyId: string };
  readonly error?: string;
  readonly stage?: string;
}

const vectors: { now: string; trustRoots: Record<string, unknown>; cases: Case[] } = JSON.parse(
  readText('signatures/vectors.json'),
);

function seconds(text: string): number {
  const value = parseUtcSeconds(text);
  if (value === undefined) throw new Error(`bad time ${text}`);
  return value;
}

function trustRoot(name: string): TrustRoot {
  return parseTrustRoot(JSON.stringify(vectors.trustRoots[name]));
}

const NOW = seconds(vectors.now);

function outcome(c: Case): unknown {
  try {
    const verified = verifyEnvelope(
      c.payloadType,
      readFileSync(new URL(`signatures/${c.envelope}`, fixtures)),
      trustRoot(c.trustRoot),
      seconds(c.now ?? vectors.now),
    );
    const { objectDigest, envelopeDigest, keyId } = verified;
    return { valid: { objectDigest, envelopeDigest, keyId } };
  } catch (error) {
    if (error instanceof SignatureError) return { error: error.code, stage: error.stage };
    throw error;
  }
}

const hex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'));

describe('signature vectors', () => {
  it.each(vectors.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
    const expected = c.valid ? { valid: c.valid } : { error: c.error, stage: c.stage };
    expect(outcome(c)).toEqual(expected);
  });

  it('verifies a sync response and binds the index to the snapshot', () => {
    const body = readText('valid/runtime-sync-response/latest.json');
    const { snapshot, index } = verifySyncResponse(body, trustRoot('default'), NOW);
    expect(index.payload.snapshot).toBe(snapshot.objectDigest);
    expect(() => verifySyncResponse(body, trustRoot('only-b'), NOW)).toThrow(/unknown_root/u);
  });
});

describe('NIST ACVP SLH-DSA-SHA2-128s sigVer subset (Node / OpenSSL)', () => {
  interface SigVer {
    tcId: number;
    reason: string;
    testPassed: boolean;
    pk: string;
    message: string;
    context: string;
    signature: string;
  }
  const acvp: { sigVer: SigVer[]; sigGen: (SigVer & { deterministic: boolean })[] } = JSON.parse(
    readText('signatures/acvp-slh-dsa-sha2-128s.json'),
  );

  it.each(acvp.sigVer.map((c) => [`${c.tcId} ${c.reason}`, c] as const))('%s', (_name, c) => {
    expect(verifyFips205(hex(c.pk), hex(c.message), hex(c.context), hex(c.signature))).toBe(
      c.testPassed,
    );
  });

  it('verifies every sigGen signature', () => {
    for (const c of acvp.sigGen) {
      expect(verifyFips205(hex(c.pk), hex(c.message), hex(c.context), hex(c.signature))).toBe(true);
    }
  });
});

describe('TS signing', () => {
  const snapshot: InstallationSnapshot = parseDocument(
    'installation-snapshot',
    readText('valid/installation-snapshot/two-tenants.json'),
  );
  const rootFile = generateSigningKey('root-ts');
  const onlineFile = generateSigningKey('online-ts');
  const root = signerFromKeyFile(rootFile);
  const online = signerFromKeyFile(onlineFile);
  const certificate = (purposes: KeyCertificate['purposes']): KeyCertificate => ({
    protocol: 1,
    keyId: online.keyId,
    alg: 'slh-dsa-sha2-128s',
    publicKey: onlineFile.publicKey,
    purposes,
    notBefore: '2026-12-01T00:00:00Z',
    notAfter: '2027-03-01T00:00:00Z',
    issuer: root.keyId,
  });
  const trust: TrustRoot = {
    protocol: 1,
    roots: [{ keyId: rootFile.keyId, alg: rootFile.alg, publicKey: rootFile.publicKey }],
  };

  it('signs and verifies a snapshot under a certified key', () => {
    const certified = certify(certificate(['snapshot', 'index']), root);
    const envelope = signEnvelope('eachform/installation-snapshot', snapshot, online, certified);
    const verified = verifyEnvelopeValue('eachform/installation-snapshot', envelope, trust, NOW);
    expect(verified.payload).toEqual(snapshot);
    expect(verified.rootKeyId).toBe('root-ts');
    expect(verified.certificate?.keyId).toBe('online-ts');
  });

  it('refuses what a verifier would reject', () => {
    const indexOnly = certify(certificate(['index']), root);
    expect(() =>
      signEnvelope('eachform/installation-snapshot', snapshot, online, indexOnly),
    ).toThrow(/does not allow/u);
    expect(() => signEnvelope('eachform/installation-snapshot', snapshot, online)).toThrow(
      /certificate is required/u,
    );
    expect(() => certify(certificate(['index']), online)).toThrow(/issuer/u);
    const invalid = { ...snapshot, notAfter: snapshot.issuedAt };
    const all = certify(certificate(['snapshot']), root);
    expect(() => signEnvelope('eachform/installation-snapshot', invalid, online, all)).toThrow(
      /semantic/u,
    );
  });

  it('refuses a key file whose public key does not belong to it', () => {
    const other = generateSigningKey('other');
    const raw = base64urlDecode(rootFile.privateKey);
    const otherPublic = base64urlDecode(other.publicKey);
    if (raw === undefined || otherPublic === undefined) throw new Error('bad fixture');
    raw.set(otherPublic, 32);
    expect(() =>
      signerFromKeyFile({
        ...rootFile,
        privateKey: base64urlEncode(raw),
        publicKey: other.publicKey,
      }),
    ).toThrow(/do not match/u);
  });

  it('never echoes a malformed private key (P3X-9)', () => {
    const padded = { ...rootFile, privateKey: `${rootFile.privateKey}==` };
    let message = '';
    try {
      signerFromKeyFile(padded);
    } catch (error) {
      message = String(error instanceof Error ? error.message : error);
    }
    expect(message).toContain('/privateKey');
    expect(message).not.toContain(rootFile.privateKey.slice(0, 16));
  });

  it('a tampered TS envelope fails in the right place', () => {
    const certified = certify(certificate(['snapshot']), root);
    const envelope: SignedEnvelope = signEnvelope(
      'eachform/installation-snapshot',
      snapshot,
      online,
      certified,
    );
    const tampered = { ...envelope, payload: { ...envelope.payload, generation: 43 } };
    expect(() =>
      verifyEnvelopeValue('eachform/installation-snapshot', tampered, trust, NOW),
    ).toThrow(/signature_invalid/u);
    expect(() =>
      verifyEnvelopeValue(
        'eachform/installation-snapshot',
        envelope,
        trust,
        seconds('2027-03-01T00:00:00Z'),
      ),
    ).toThrow(/certificate_expired/u);
  });
});
