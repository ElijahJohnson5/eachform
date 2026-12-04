/**
 * Signed envelopes, key certificates and trust roots: SLH-DSA-SHA2-128s (FIPS 205), per
 * ADR-0010. Specified in `protocol/README.md` ("Signatures") and mirrored in
 * `eachform_protocol::signature`; both assert `protocol/fixtures/signatures/`.
 *
 * Node only (`node:crypto`, OpenSSL 3.5), so it lives behind its own entry point,
 * `@eachform/protocol/signature`; browser and guest bundles never pull it in.
 *
 * The signed message is `adaptive-signature-v1\n<payloadType>\n<RFC 8785 payload>`, signed with
 * the payload type as FIPS 205 context. Verification: decode the envelope strictly, check the
 * payload type, verify the certificate under a trusted root (signature, validity at `now`),
 * check its purpose and key, then the envelope signature, then decode the payload strictly.
 * Every failure is a {@link SignatureError} with a stable `code`.
 */

import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as nodeSign,
  verify as nodeVerify,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';

import { canonicalBytes, digestJson } from './canonical.ts';
import type { Digest } from './canonical.ts';
import { base64urlDecode, base64urlEncode } from './encoding.ts';
import { ProtocolError } from './errors.ts';
import type { Stage } from './errors.ts';
import type { DocumentName } from './generated/schemas.ts';
import { DOCUMENTS } from './generated/schemas.ts';
import type {
  ArtifactDescriptor,
  InstallationIndex,
  InstallationSnapshot,
  KeyCertificate,
  PayloadType,
  PublicKey,
  RuntimeSyncResponse,
  SignedEnvelope,
  SigningKey,
  TrustRoot,
} from './generated/types.ts';
import { parseDocument, validateValue } from './index.ts';
import { checkLimits } from './json.ts';
import { parseUtcSeconds } from './utc.ts';

// Protocol identity, not a missed rename: the `adaptive` names below are wire/signed identity
// and change only with a protocol version bump.
/** First line of every signed message (scheme version 1). */
export const SIGNING_PREFIX = 'adaptive-signature-v1';
/** The one v1 signature algorithm. */
export const SIGNATURE_ALG = 'slh-dsa-sha2-128s';
/** Node's key type name for it. */
const NODE_KEY_TYPE = 'slh-dsa-sha2-128s';
/** SLH-DSA-SHA2-128s public key size. */
export const PUBLIC_KEY_BYTES = 32;
/** SLH-DSA-SHA2-128s private key size (`SK.seed || SK.prf || PK.seed || PK.root`). */
export const PRIVATE_KEY_BYTES = 64;
/** SLH-DSA-SHA2-128s signature size. */
export const SIGNATURE_BYTES = 7856;

/** What a certified online key may sign. */
export type Purpose = KeyCertificate['purposes'][number];

/** The payload document of each payload type. */
export interface PayloadDocuments {
  'adaptive/key-certificate': KeyCertificate;
  'adaptive/artifact': ArtifactDescriptor;
  'adaptive/installation-snapshot': InstallationSnapshot;
  'adaptive/installation-index': InstallationIndex;
}

const PAYLOAD_DOCUMENTS: Readonly<Record<PayloadType, DocumentName>> = {
  'adaptive/key-certificate': 'key-certificate',
  'adaptive/artifact': 'artifact-descriptor',
  'adaptive/installation-snapshot': 'installation-snapshot',
  'adaptive/installation-index': 'installation-index',
};

const PURPOSES: Readonly<Record<PayloadType, Purpose | undefined>> = {
  'adaptive/key-certificate': undefined,
  'adaptive/artifact': 'artifact',
  'adaptive/installation-snapshot': 'snapshot',
  'adaptive/installation-index': 'index',
};

/** Stable error codes, identical to `SignatureError::code` in Rust. */
export type SignatureErrorCode =
  | 'invalid_envelope'
  | 'wrong_payload_type'
  | 'unknown_root'
  | 'alg_mismatch'
  | 'certificate_signature_invalid'
  | 'invalid_certificate'
  | 'issuer_mismatch'
  | 'certificate_not_yet_valid'
  | 'certificate_expired'
  | 'wrong_purpose'
  | 'key_mismatch'
  | 'signature_invalid'
  | 'invalid_payload';

/** An envelope was rejected. Match on `code` (and `stage` for the `invalid_*` codes). */
export class SignatureError extends Error {
  readonly code: SignatureErrorCode;
  readonly stage: Stage | undefined;

  constructor(code: SignatureErrorCode, detail?: string, stage?: Stage) {
    super(detail === undefined ? code : `${code}: ${detail}`);
    this.name = 'SignatureError';
    this.code = code;
    this.stage = stage;
  }
}

function protocolFailure(code: SignatureErrorCode, error: unknown): SignatureError {
  if (error instanceof ProtocolError) return new SignatureError(code, error.message, error.stage);
  throw error;
}

/** A verified envelope. */
export interface Verified<T> {
  /** The decoded payload. */
  readonly payload: T;
  /** Digest of the payload: the object's identity. */
  readonly objectDigest: Digest;
  /** Digest of the whole envelope. */
  readonly envelopeDigest: Digest;
  /** Id of the key that signed the payload. */
  readonly keyId: string;
  /** Id of the trusted root the chain ends in. */
  readonly rootKeyId: string;
  /** The online key's certificate (absent for a key certificate envelope). */
  readonly certificate: KeyCertificate | undefined;
}

/** The bytes that are signed: `adaptive-signature-v1\n<payloadType>\n<canonical payload>`. */
export function signingMessage(payloadType: PayloadType, canonicalPayload: Uint8Array): Uint8Array {
  const prefix = new TextEncoder().encode(`${SIGNING_PREFIX}\n${payloadType}\n`);
  const message = new Uint8Array(prefix.length + canonicalPayload.length);
  message.set(prefix);
  message.set(canonicalPayload, prefix.length);
  return message;
}

function publicKeyObject(publicKey: Uint8Array): KeyObject | undefined {
  if (publicKey.length !== PUBLIC_KEY_BYTES) return undefined;
  return createPublicKey({
    key: publicKey,
    format: 'raw-public',
    asymmetricKeyType: NODE_KEY_TYPE,
  });
}

/**
 * Plain FIPS 205 SLH-DSA-SHA2-128s verification of `signature` over `message` with context
 * `context`. `false` for keys or signatures of the wrong length or a context over 255 bytes.
 */
export function verifyFips205(
  publicKey: Uint8Array,
  message: Uint8Array,
  context: Uint8Array,
  signature: Uint8Array,
): boolean {
  const key = publicKeyObject(publicKey);
  if (key === undefined || signature.length !== SIGNATURE_BYTES || context.length > 255) {
    return false;
  }
  return nodeVerify(null, message, { key, context }, signature);
}

/** Verifies one signature over the protocol's message for `payloadType`. */
export function verifySignature(
  publicKey: Uint8Array,
  payloadType: PayloadType,
  canonicalPayload: Uint8Array,
  signature: Uint8Array,
): boolean {
  const context = new TextEncoder().encode(payloadType);
  return verifyFips205(
    publicKey,
    signingMessage(payloadType, canonicalPayload),
    context,
    signature,
  );
}

function rootFor(trust: TrustRoot, keyId: string): TrustRoot['roots'][number] | undefined {
  return trust.roots.find((root) => root.keyId === keyId);
}

function decodeKey(text: string): Uint8Array | undefined {
  const bytes = base64urlDecode(text);
  return bytes?.length === PUBLIC_KEY_BYTES ? bytes : undefined;
}

function decodeSignature(text: string): Uint8Array | undefined {
  const bytes = base64urlDecode(text);
  return bytes?.length === SIGNATURE_BYTES ? bytes : undefined;
}

function verifyCertificate(
  envelope: Pick<SignedEnvelope, 'payload' | 'signature'>,
  trust: TrustRoot,
  now: number,
): { certificate: KeyCertificate; rootKeyId: string } {
  const root = rootFor(trust, envelope.signature.keyId);
  if (root === undefined) throw new SignatureError('unknown_root');
  if (root.alg !== envelope.signature.alg) throw new SignatureError('alg_mismatch');
  const canonical = canonicalBytes(envelope.payload);
  try {
    checkLimits(canonical, DOCUMENTS['key-certificate']);
  } catch (error) {
    throw protocolFailure('invalid_certificate', error);
  }
  const key = decodeKey(root.publicKey);
  const signature = decodeSignature(envelope.signature.value);
  if (
    key === undefined ||
    signature === undefined ||
    !verifySignature(key, 'adaptive/key-certificate', canonical, signature)
  ) {
    throw new SignatureError('certificate_signature_invalid');
  }
  let certificate: KeyCertificate;
  try {
    certificate = parseDocument('key-certificate', canonical);
  } catch (error) {
    throw protocolFailure('invalid_certificate', error);
  }
  if (certificate.issuer !== root.keyId) throw new SignatureError('issuer_mismatch');
  const notBefore = parseUtcSeconds(certificate.notBefore);
  const notAfter = parseUtcSeconds(certificate.notAfter);
  if (notBefore === undefined || notAfter === undefined) {
    throw new SignatureError('invalid_certificate', 'invalid validity times', 'semantic');
  }
  if (now < notBefore) throw new SignatureError('certificate_not_yet_valid');
  if (now >= notAfter) throw new SignatureError('certificate_expired');
  return { certificate, rootKeyId: root.keyId };
}

/**
 * Verifies an already-parsed envelope as `payloadType` under `trust` at `now` (Unix seconds).
 * The value is validated as a `signed-envelope` first.
 *
 * @throws {SignatureError} the first failing check, in the order of the Rust
 *   `verify_envelope_value`
 */
export function verifyEnvelopeValue<P extends PayloadType>(
  payloadType: P,
  envelope: unknown,
  trust: TrustRoot,
  now: number,
): Verified<PayloadDocuments[P]> {
  try {
    validateValue('signed-envelope', envelope);
  } catch (error) {
    throw protocolFailure('invalid_envelope', error);
  }
  if (envelope.payloadType !== payloadType) {
    throw new SignatureError(
      'wrong_payload_type',
      `expected ${payloadType}, found ${envelope.payloadType}`,
    );
  }
  const purpose = PURPOSES[payloadType];
  const document = PAYLOAD_DOCUMENTS[payloadType];
  if (purpose === undefined) {
    const { rootKeyId } = verifyCertificate(envelope, trust, now);
    return {
      payload: decodePayload(payloadType, canonicalBytes(envelope.payload)),
      objectDigest: digestJson(envelope.payload),
      envelopeDigest: digestJson(envelope),
      keyId: envelope.signature.keyId,
      rootKeyId,
      certificate: undefined,
    };
  }
  if (envelope.certificate === undefined) {
    throw new SignatureError('invalid_envelope', 'the envelope has no certificate', 'semantic');
  }
  const { certificate, rootKeyId } = verifyCertificate(envelope.certificate, trust, now);
  if (!certificate.purposes.includes(purpose)) throw new SignatureError('wrong_purpose');
  if (envelope.signature.keyId !== certificate.keyId) throw new SignatureError('key_mismatch');
  if (envelope.signature.alg !== certificate.alg) throw new SignatureError('alg_mismatch');
  const key = decodeKey(certificate.publicKey);
  const canonical = canonicalBytes(envelope.payload);
  try {
    checkLimits(canonical, DOCUMENTS[document]);
  } catch (error) {
    throw protocolFailure('invalid_payload', error);
  }
  const signature = decodeSignature(envelope.signature.value);
  if (
    key === undefined ||
    signature === undefined ||
    !verifySignature(key, payloadType, canonical, signature)
  ) {
    throw new SignatureError('signature_invalid');
  }
  return {
    payload: decodePayload(payloadType, canonical),
    objectDigest: digestJson(envelope.payload),
    envelopeDigest: digestJson(envelope),
    keyId: envelope.signature.keyId,
    rootKeyId,
    certificate,
  };
}

function decodePayload<P extends PayloadType>(
  payloadType: P,
  canonical: Uint8Array,
): PayloadDocuments[P] {
  try {
    // The registry maps each payload type to its document; the cast names that pairing.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return parseDocument(PAYLOAD_DOCUMENTS[payloadType], canonical) as PayloadDocuments[P];
  } catch (error) {
    throw protocolFailure('invalid_payload', error);
  }
}

/**
 * Verifies a `signed-envelope` from raw bytes (or text) as `payloadType` under `trust` at `now`
 * (Unix seconds). Runs the envelope's limits, parse, schema and semantic stages first.
 *
 * @throws {SignatureError}
 */
export function verifyEnvelope<P extends PayloadType>(
  payloadType: P,
  input: Uint8Array | string,
  trust: TrustRoot,
  now: number,
): Verified<PayloadDocuments[P]> {
  let envelope: SignedEnvelope;
  try {
    envelope = parseDocument('signed-envelope', input);
  } catch (error) {
    throw protocolFailure('invalid_envelope', error);
  }
  return verifyEnvelopeValue(payloadType, envelope, trust, now);
}

/**
 * Verifies a `GET /api/v1/runtime/snapshots/latest` body: the document, then both envelopes.
 *
 * @throws {SignatureError}
 */
export function verifySyncResponse(
  input: Uint8Array | string,
  trust: TrustRoot,
  now: number,
): {
  snapshot: Verified<InstallationSnapshot>;
  index: Verified<InstallationIndex>;
} {
  let response: RuntimeSyncResponse;
  try {
    response = parseDocument('runtime-sync-response', input);
  } catch (error) {
    throw protocolFailure('invalid_envelope', error);
  }
  return {
    snapshot: verifyEnvelopeValue('adaptive/installation-snapshot', response.snapshot, trust, now),
    index: verifyEnvelopeValue('adaptive/installation-index', response.index, trust, now),
  };
}

/** Reads and validates a trust root (`trust-root`). */
export function parseTrustRoot(input: Uint8Array | string): TrustRoot {
  return parseDocument('trust-root', input);
}

// ---------------------------------------------------------------------------------------------
// Signing (tests and tools; production signing is the control plane's, in Rust)
// ---------------------------------------------------------------------------------------------

/** Signs messages for one key. */
export interface Signer {
  readonly keyId: string;
  readonly alg: typeof SIGNATURE_ALG;
  readonly publicKey: Uint8Array;
  /** Signs `message` with FIPS 205 context `context` (hedged: Node has no deterministic mode). */
  sign(message: Uint8Array, context: Uint8Array): Uint8Array;
}

/**
 * Validates a document that holds secrets: a rejection never carries a value from it (stage and
 * instance paths only), so printing the error cannot leak key material.
 */
function validateSecret(name: 'signing-key', value: unknown): asserts value is SigningKey {
  try {
    validateValue(name, value);
  } catch (error) {
    if (error instanceof ProtocolError) throw error.redacted();
    // oxlint-disable-next-line preserve-caught-error -- the cause could quote key material
    throw new Error(`invalid ${name} document`);
  }
}

/** A new `signing-key` document from Node's RNG. */
export function generateSigningKey(keyId: string): SigningKey {
  const { privateKey, publicKey } = generateKeyPairSync(NODE_KEY_TYPE);
  const file = {
    protocol: 1,
    keyId,
    alg: SIGNATURE_ALG,
    privateKey: base64urlEncode(privateKey.export({ format: 'raw-private' })),
    publicKey: base64urlEncode(publicKey.export({ format: 'raw-public' })),
  };
  validateSecret('signing-key', file);
  return file;
}

/**
 * A signer for a validated `signing-key` document. Node accepts a private key whose `PK.root`
 * does not belong to its seeds, so this signs a probe and verifies it under the file's public
 * key before returning.
 *
 * @throws {Error} when the keys do not belong together
 */
export function signerFromKeyFile(file: SigningKey): Signer {
  validateSecret('signing-key', file);
  const raw = base64urlDecode(file.privateKey);
  const publicKey = base64urlDecode(file.publicKey);
  if (raw === undefined || publicKey === undefined) throw new Error('invalid key encoding');
  const key = createPrivateKey({
    key: raw,
    format: 'raw-private',
    asymmetricKeyType: NODE_KEY_TYPE,
  });
  const signer: Signer = {
    keyId: file.keyId,
    alg: SIGNATURE_ALG,
    publicKey,
    sign: (message, context) => new Uint8Array(nodeSign(null, message, { key, context })),
  };
  const probe = new TextEncoder().encode('eachform key check');
  if (!verifyFips205(publicKey, probe, probe, signer.sign(probe, probe))) {
    throw new Error('the private and public keys do not match');
  }
  return signer;
}

/** The `public-key` document of a key file. */
export function publicKeyOf(file: SigningKey): PublicKey {
  return { protocol: 1, keyId: file.keyId, alg: file.alg, publicKey: file.publicKey };
}

function certificatePayload(certificate: SignedEnvelope): KeyCertificate {
  if (certificate.payloadType !== 'adaptive/key-certificate') {
    throw new Error('the certificate is not an adaptive/key-certificate envelope');
  }
  return parseDocument('key-certificate', canonicalBytes(certificate.payload));
}

/**
 * Signs `payload` (a document of `payloadType`) into an envelope, with the same refusals as
 * the Rust `sign_value`: the payload must be valid, a key certificate is signed by the root it
 * names without a certificate, and anything else needs a certificate for this signer and
 * purpose.
 *
 * @throws {ProtocolError} for an invalid payload; {Error} for a certificate mismatch
 */
export function signEnvelope<P extends PayloadType>(
  payloadType: P,
  payload: PayloadDocuments[P],
  signer: Signer,
  certificate?: SignedEnvelope,
): SignedEnvelope {
  const canonical = canonicalBytes(payload);
  const document = PAYLOAD_DOCUMENTS[payloadType];
  checkLimits(canonical, DOCUMENTS[document]);
  validateValue(document, payload);
  const purpose = PURPOSES[payloadType];
  const publicKey = base64urlEncode(signer.publicKey);
  if (purpose === undefined) {
    if (certificate !== undefined) {
      throw new Error('a key certificate is signed by a root, without a certificate');
    }
    const issuer: unknown = Reflect.get(payload, 'issuer');
    if (issuer !== signer.keyId) {
      throw new Error("a key certificate's issuer must be the signing root");
    }
  } else {
    if (certificate === undefined) throw new Error("the signer's key certificate is required");
    const cert = certificatePayload(certificate);
    if (cert.keyId !== signer.keyId || cert.publicKey !== publicKey || cert.alg !== signer.alg) {
      throw new Error(
        `the certificate is for key ${cert.keyId}, not for the signer ${signer.keyId}`,
      );
    }
    if (!cert.purposes.includes(purpose)) {
      throw new Error(`the certificate does not allow ${payloadType}`);
    }
  }
  const context = new TextEncoder().encode(payloadType);
  const signature = signer.sign(signingMessage(payloadType, canonical), context);
  if (!verifySignature(signer.publicKey, payloadType, canonical, signature)) {
    throw new Error("the signature does not verify under the signer's public key");
  }
  const envelope: SignedEnvelope = {
    protocol: 1,
    payloadType,
    payload,
    signature: { keyId: signer.keyId, alg: SIGNATURE_ALG, value: base64urlEncode(signature) },
  };
  if (certificate !== undefined) {
    const { protocol, payloadType: kind, payload: body, signature: block } = certificate;
    if (kind !== 'adaptive/key-certificate') throw new Error('not a key certificate envelope');
    envelope.certificate = { protocol, payloadType: kind, payload: body, signature: block };
  }
  return envelope;
}

/** A root signs a key certificate. */
export function certify(certificate: KeyCertificate, root: Signer): SignedEnvelope {
  return signEnvelope('adaptive/key-certificate', certificate, root);
}
