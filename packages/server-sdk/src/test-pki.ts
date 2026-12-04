/**
 * Test-only PKI: a throwaway CA and a `localhost` server certificate, built in memory with
 * `node:crypto` so TLS tests need no OpenSSL CLI and no private keys in the repository. Node can
 * parse X.509 but not issue it, so this encodes the few DER structures a certificate needs.
 * Used by this package's tests only; not exported from the package entry points.
 */

import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';

/** The TCP port a test server listens on. */
export function listeningPort(server: { address(): AddressInfo | string | null }): number {
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  return address.port;
}

/** Signature algorithm for both the CA and the leaf. */
export type TestPkiAlgorithm = 'ecdsa-p256' | 'ml-dsa-65';

export interface TestPki {
  /** CA certificate, PEM. Trust this in the client. */
  readonly ca: string;
  /** Server certificate for `localhost` and `127.0.0.1`, PEM. */
  readonly cert: string;
  /** Server private key, PKCS#8 PEM. */
  readonly key: string;
}

/** Issues a fresh CA and server certificate valid for one hour. */
export function createTestPki(algorithm: TestPkiAlgorithm): TestPki {
  const caKeys = generateKeys(algorithm);
  const serverKeys = generateKeys(algorithm);
  const caName = name('eachform test CA');
  const ca = issue({
    algorithm,
    issuer: caName,
    subject: caName,
    subjectPublicKey: caKeys.publicKey,
    signingKey: caKeys.privateKey,
    extensions: [
      extension(OID.basicConstraints, true, seq(BOOLEAN_TRUE)),
      // keyCertSign (bit 5) and cRLSign (bit 6)
      extension(OID.keyUsage, true, tlv(0x03, Buffer.from([0x01, 0x06]))),
    ],
  });
  const cert = issue({
    algorithm,
    issuer: caName,
    subject: name('localhost'),
    subjectPublicKey: serverKeys.publicKey,
    signingKey: caKeys.privateKey,
    extensions: [
      extension(OID.basicConstraints, true, seq()),
      // digitalSignature (bit 0)
      extension(OID.keyUsage, true, tlv(0x03, Buffer.from([0x07, 0x80]))),
      extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
      extension(
        OID.subjectAltName,
        false,
        seq(tlv(0x82, Buffer.from('localhost', 'ascii')), tlv(0x87, Buffer.from([127, 0, 0, 1]))),
      ),
    ],
  });
  return {
    ca: pem('CERTIFICATE', ca),
    cert: pem('CERTIFICATE', cert),
    key: serverKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

const OID = {
  commonName: '2.5.4.3',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  extKeyUsage: '2.5.29.37',
  subjectAltName: '2.5.29.17',
  serverAuth: '1.3.6.1.5.5.7.3.1',
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  mlDsa65: '2.16.840.1.101.3.4.3.18',
} as const;

const BOOLEAN_TRUE = Buffer.from([0x01, 0x01, 0xff]);

function generateKeys(algorithm: TestPkiAlgorithm): {
  publicKey: KeyObject;
  privateKey: KeyObject;
} {
  return algorithm === 'ecdsa-p256'
    ? generateKeyPairSync('ec', { namedCurve: 'P-256' })
    : generateKeyPairSync('ml-dsa-65');
}

interface IssueOptions {
  readonly algorithm: TestPkiAlgorithm;
  readonly issuer: Buffer;
  readonly subject: Buffer;
  readonly subjectPublicKey: KeyObject;
  readonly signingKey: KeyObject;
  readonly extensions: readonly Buffer[];
}

function issue(options: IssueOptions): Buffer {
  const signatureAlgorithm = seq(
    oid(options.algorithm === 'ecdsa-p256' ? OID.ecdsaWithSha256 : OID.mlDsa65),
  );
  const serial = randomBytes(16);
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40; // positive, minimal DER INTEGER
  const now = Date.now();
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))), // version v3
    tlv(0x02, serial),
    signatureAlgorithm,
    options.issuer,
    seq(utcTime(new Date(now - 60_000)), utcTime(new Date(now + 3_600_000))),
    options.subject,
    options.subjectPublicKey.export({ type: 'spki', format: 'der' }),
    tlv(0xa3, seq(...options.extensions)),
  );
  // ECDSA signs a SHA-256 digest (DER signature); ML-DSA signs the message itself.
  const signature = sign(
    options.algorithm === 'ecdsa-p256' ? 'sha256' : null,
    tbs,
    options.signingKey,
  );
  return seq(tbs, signatureAlgorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
}

function name(commonName: string): Buffer {
  return seq(tlv(0x31, seq(oid(OID.commonName), tlv(0x0c, Buffer.from(commonName, 'utf8')))));
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return critical ? seq(oid(id), BOOLEAN_TRUE, tlv(0x04, value)) : seq(oid(id), tlv(0x04, value));
}

function utcTime(date: Date): Buffer {
  const text = date.toISOString().replace(/[-:T]/g, '').slice(2, 14);
  return tlv(0x17, Buffer.from(`${text}Z`, 'ascii'));
}

function oid(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split('.').map(Number);
  const bytes = [40 * first + second];
  for (const arc of rest) {
    const groups = [arc & 0x7f];
    for (let value = arc >>> 7; value > 0; value >>>= 7) groups.unshift((value & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function seq(...items: readonly Buffer[]): Buffer {
  return tlv(0x30, Buffer.concat(items));
}

function tlv(tag: number, value: Buffer): Buffer {
  const length = value.length;
  let header: number[];
  if (length < 0x80) header = [tag, length];
  else if (length < 0x100) header = [tag, 0x81, length];
  else header = [tag, 0x82, length >> 8, length & 0xff];
  return Buffer.concat([Buffer.from(header), value]);
}

function pem(label: string, der: Buffer): string {
  const lines = der.toString('base64').match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}
