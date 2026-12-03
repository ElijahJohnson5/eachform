/**
 * `@adaptive/server/tls`: TLS client settings for ADR-0010. TLS 1.3 only (no 1.2 fallback) and
 * post-quantum key exchange only (X25519MLKEM768 by default), with certificate and host name
 * verification always on. For `node:tls`, `node:https` agents, and node-postgres (`pg`) pools.
 *
 * Node 26 (OpenSSL 3.5) offers X25519MLKEM768 first by default but still accepts TLS 1.2 and
 * classical groups; these options make the client refuse both instead of silently downgrading.
 */

import { readFileSync } from 'node:fs';
import type { ConnectionOptions, TLSSocket } from 'node:tls';

/** Key exchange groups the policy allows: the hybrid default and pure ML-KEM (FIPS 203). */
export type PostQuantumGroup = 'X25519MLKEM768' | 'MLKEM768' | 'MLKEM1024';

export const POST_QUANTUM_GROUPS: readonly PostQuantumGroup[] = [
  'X25519MLKEM768',
  'MLKEM768',
  'MLKEM1024',
];

/** Groups offered when none are given: the hybrid group, which stays secure if either half holds. */
export const DEFAULT_TLS_GROUPS: readonly PostQuantumGroup[] = ['X25519MLKEM768'];

export interface SecureTlsInput {
  /**
   * CA certificates (PEM) to trust instead of Node's bundled public roots, such as a private CA.
   */
  readonly ca?: string | Buffer | readonly (string | Buffer)[];
  /**
   * Key exchange groups in preference order, post-quantum only. Pure ML-KEM only makes sense
   * where both ends are ours. Default: {@link DEFAULT_TLS_GROUPS}.
   */
  readonly groups?: readonly PostQuantumGroup[];
}

/**
 * TLS client options: `minVersion`/`maxVersion` TLS 1.3, `ecdhCurve` limited to post-quantum
 * groups (in TLS 1.3 this is the group list), certificate verification on.
 *
 * @throws {TypeError} for an empty or non-post-quantum group list
 */
export function secureTlsOptions(input: SecureTlsInput = {}): ConnectionOptions {
  const groups = input.groups ?? DEFAULT_TLS_GROUPS;
  if (groups.length === 0 || !groups.every((group) => POST_QUANTUM_GROUPS.includes(group))) {
    throw new TypeError(
      `TLS groups must be a non-empty subset of ${POST_QUANTUM_GROUPS.join(', ')}`,
    );
  }
  const options: ConnectionOptions = {
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
    ecdhCurve: groups.join(':'),
    rejectUnauthorized: true,
  };
  if (input.ca !== undefined) {
    options.ca =
      typeof input.ca === 'string' || Buffer.isBuffer(input.ca) ? input.ca : [...input.ca];
  }
  return options;
}

/** What a TLS socket negotiated, for logs and tests. */
export interface NegotiatedTls {
  /** `TLSv1.3`, ..., or `null` before the handshake. */
  readonly protocol: string | null;
  /** Key exchange group, e.g. `X25519MLKEM768` or `X25519`; undefined if Node does not report it. */
  readonly group: string | undefined;
}

/** The protocol version and key exchange group of a connected client socket. */
export function negotiatedTls(socket: TLSSocket): NegotiatedTls {
  const info: unknown = socket.getEphemeralKeyInfo();
  const group =
    typeof info === 'object' && info !== null && 'name' in info && typeof info.name === 'string'
      ? info.name
      : undefined;
  return { protocol: socket.getProtocol(), group };
}

/** node-postgres pool/client settings: the URL without TLS parameters, plus `ssl`. */
export interface PostgresTlsConfig {
  readonly connectionString: string;
  readonly ssl: ConnectionOptions;
}

/** URL parameters that would change TLS in node-postgres; only the two below are supported. */
const SSL_PARAMETER = /^(ssl.*|uselibpqcompat)$/;

/**
 * Turns a libpq-style URL into node-postgres settings that enforce the TLS policy:
 * `new Pool({ ...postgresTlsConfig(url), max: 10 })`.
 *
 * node-postgres lets TLS parameters in the URL replace the `ssl` option, so they are removed
 * from the URL and applied here instead. `sslmode` must be absent or `verify-full` (TLS is not
 * optional); `sslrootcert` is a CA file to trust (else `input.ca`, else Node's public roots).
 * Other `ssl*` parameters are rejected rather than ignored.
 *
 * @throws {TypeError} for an invalid URL or an unsupported TLS parameter (never echoes the URL)
 */
export function postgresTlsConfig(url: string, input: SecureTlsInput = {}): PostgresTlsConfig {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError('database URL is not a valid URL');
  }
  const mode = parsed.searchParams.get('sslmode');
  if (mode !== null && mode !== 'verify-full') {
    throw new TypeError(`sslmode=${mode} is not allowed; use verify-full or leave it out`);
  }
  const rootCert = parsed.searchParams.get('sslrootcert');
  for (const key of parsed.searchParams.keys()) {
    if (key !== 'sslmode' && key !== 'sslrootcert' && SSL_PARAMETER.test(key)) {
      throw new TypeError(`database URL parameter ${key} is not supported`);
    }
  }
  parsed.searchParams.delete('sslmode');
  parsed.searchParams.delete('sslrootcert');

  const ca = rootCert === null ? input.ca : readFileSync(rootCert, 'utf8');
  return {
    connectionString: parsed.toString(),
    ssl: secureTlsOptions({ ...input, ...(ca === undefined ? {} : { ca }) }),
  };
}
