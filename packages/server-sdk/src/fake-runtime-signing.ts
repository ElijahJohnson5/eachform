// Test signing keys and installation indexes the SDK accepts under a test trust root.

import { createPrivateKey, sign as nodeSign } from 'node:crypto';

import {
  MAX_CERTIFICATE_LIFETIME_DAYS,
  base64urlDecode,
  digestJson,
  formatUtcSeconds,
  nowUnixSeconds,
  parseUtcSeconds,
  validateValue,
} from '@eachform/protocol';
import type {
  InstallationIndex,
  KeyCertificate,
  SignedEnvelope,
  SigningKey,
  TrustRoot,
} from '@eachform/protocol';
import {
  SIGNATURE_ALG,
  certify,
  generateSigningKey,
  signEnvelope,
} from '@eachform/protocol/signature';
import type { Signer } from '@eachform/protocol/signature';

/** Root and online test keys that sign installation indexes the SDK accepts under `trustRoot`. */
export interface TestSigningAuthority {
  /** The `trust-root` document to give the SDK (`installationIndex.trustRoot`). */
  readonly trustRoot: TrustRoot;
  /** Signs an index (an `eachform/installation-index` envelope with the online key's certificate). */
  signIndex(index: InstallationIndex): SignedEnvelope;
}

export interface TestSigningOptions {
  /** Default `test-root`. */
  readonly rootKeyId?: string;
  /** Default `test-online`. */
  readonly onlineKeyId?: string;
  /**
   * Online key certificate validity (`utcSeconds`), at most 400 days (ADR-0010). Default: 200
   * days either side of now; with only one bound given, the other is 400 days away from it.
   */
  readonly notBefore?: string;
  readonly notAfter?: string;
  /** Default all three (`artifact`, `snapshot`, `index`). */
  readonly purposes?: KeyCertificate['purposes'];
}

const DAY_SECONDS = 86_400;

function testSeconds(text: string): number {
  const value = parseUtcSeconds(text);
  if (value === undefined) throw new Error(`invalid test certificate time ${text}`);
  return value;
}

function testTime(seconds: number): string {
  const text = formatUtcSeconds(seconds);
  if (text === undefined) throw new Error(`invalid test certificate time ${seconds}`);
  return text;
}

function certificateWindow(options: TestSigningOptions): { notBefore: string; notAfter: string } {
  const span = MAX_CERTIFICATE_LIFETIME_DAYS * DAY_SECONDS;
  const notBefore =
    options.notBefore === undefined
      ? options.notAfter === undefined
        ? nowUnixSeconds() - span / 2
        : testSeconds(options.notAfter) - span
      : testSeconds(options.notBefore);
  const notAfter =
    options.notAfter === undefined ? notBefore + span : testSeconds(options.notAfter);
  return { notBefore: testTime(notBefore), notAfter: testTime(notAfter) };
}

/** A signer over a test key file, without the probe signature `signerFromKeyFile` spends. */
function testSigner(file: SigningKey): Signer {
  const raw = base64urlDecode(file.privateKey);
  const publicKey = base64urlDecode(file.publicKey);
  if (raw === undefined || publicKey === undefined) throw new Error('invalid test key');
  const key = createPrivateKey({
    key: Buffer.from(raw),
    format: 'raw-private',
    asymmetricKeyType: 'slh-dsa-sha2-128s',
  });
  return {
    keyId: file.keyId,
    alg: SIGNATURE_ALG,
    publicKey,
    sign: (message, context) => new Uint8Array(nodeSign(null, message, { key, context })),
  };
}

/**
 * Fresh SLH-DSA test keys: a root, an online key it certifies, and the matching trust root. The
 * keys live in memory only; never use them outside tests. Signing takes a few hundred ms (SLH-DSA
 * signatures are slow by design), so create one authority per test file and sign each index once.
 */
export function createTestSigningAuthority(options: TestSigningOptions = {}): TestSigningAuthority {
  const rootFile = generateSigningKey(options.rootKeyId ?? 'test-root');
  const onlineFile = generateSigningKey(options.onlineKeyId ?? 'test-online');
  const root = testSigner(rootFile);
  const online = testSigner(onlineFile);
  const certificate = certify(
    {
      protocol: 1,
      keyId: online.keyId,
      alg: SIGNATURE_ALG,
      publicKey: onlineFile.publicKey,
      purposes: options.purposes ?? ['artifact', 'snapshot', 'index'],
      ...certificateWindow(options),
      issuer: root.keyId,
    },
    root,
  );
  return {
    trustRoot: {
      protocol: 1,
      roots: [{ keyId: rootFile.keyId, alg: rootFile.alg, publicKey: rootFile.publicKey }],
    },
    signIndex: (index) => signEnvelope('eachform/installation-index', index, online, certificate),
  };
}

export interface TestIndexOptions {
  readonly app: string;
  /** The control plane's environment: id (UUIDv7) and name. */
  readonly environment: { readonly id: string; readonly name: string };
  readonly generation: number;
  /** Tenant to the hooks it has guards on (sorted for you). Default none. */
  readonly tenants?: Readonly<Record<string, readonly string[]>>;
  /** Tenant to the slots (and regions) it has feature UI in (sorted for you). Default none. */
  readonly slots?: Readonly<Record<string, readonly string[]>>;
  /** `utcSeconds`. */
  readonly issuedAt: string;
  /** `utcSeconds`, after `issuedAt`. */
  readonly notAfter: string;
  /** The snapshot's object digest. Default: a digest derived from the generation. */
  readonly snapshot?: string;
}

/** `values` sorted and unique, or `undefined` when there are none. */
function sorted(values: readonly string[] | undefined): [string, ...string[]] | undefined {
  const [first, ...rest] = [...new Set(values ?? [])].toSorted();
  return first === undefined ? undefined : [first, ...rest];
}

/** An `installation-index` document for tests (validated). */
export function testInstallationIndex(options: TestIndexOptions): InstallationIndex {
  const names = new Set([
    ...Object.keys(options.tenants ?? {}),
    ...Object.keys(options.slots ?? {}),
  ]);
  const tenants: InstallationIndex['tenants'] = {};
  for (const tenant of [...names].toSorted()) {
    const hooks = sorted(options.tenants?.[tenant]);
    const slots = sorted(options.slots?.[tenant]);
    if (hooks === undefined && slots === undefined) continue;
    tenants[tenant] = {
      ...(hooks === undefined ? {} : { hooks }),
      ...(slots === undefined ? {} : { slots }),
    };
  }
  const index: InstallationIndex = {
    protocol: 1,
    app: options.app,
    environment: { id: options.environment.id, name: options.environment.name },
    generation: options.generation,
    snapshot: options.snapshot ?? digestJson({ testSnapshot: options.generation }),
    issuedAt: options.issuedAt,
    notAfter: options.notAfter,
    tenants,
  };
  validateValue('installation-index', index);
  return index;
}
