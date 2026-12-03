// The compose Postgres against the ADR-0010 TLS policy. Needs `mise run infra:up`; runs in
// `mise run tls:check` (ADAPTIVE_TLS_CHECK=1) and is skipped in the plain unit test run.

import { readFileSync } from 'node:fs';
import { connect as connectTcp } from 'node:net';
import { dirname, join } from 'node:path';
import { TLSSocket, connect as connectTls } from 'node:tls';
import type { ConnectionOptions } from 'node:tls';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { negotiatedTls, postgresTlsConfig, secureTlsOptions } from './tls.ts';
import type { NegotiatedTls } from './tls.ts';

const enabled = process.env['ADAPTIVE_TLS_CHECK'] === '1';

/** Public key type of the server certificate for each infra/tls/dev-pki.sh algorithm. */
const KEY_TYPES: Readonly<Record<string, string>> = {
  'ecdsa-p256': 'ec',
  mldsa44: 'ml-dsa-44',
  mldsa65: 'ml-dsa-65',
  mldsa87: 'ml-dsa-87',
};

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '')
    throw new Error(`${name} is not set (mise run tls:check)`);
  return value;
}

type Outcome = NegotiatedTls | { readonly refused: string };

/** Postgres `SSLRequest`, then a TLS handshake on the same socket. Never rejects. */
async function handshake(options: ConnectionOptions): Promise<Outcome> {
  const socket = connectTcp(Number(requiredEnv('POSTGRES_PORT')), '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve).once('error', reject);
  });
  socket.write(Buffer.from([0, 0, 0, 8, 0x04, 0xd2, 0x16, 0x2f]));
  const answer = await new Promise<Buffer>((resolve) => socket.once('data', resolve));
  if (answer.toString('latin1') !== 'S') return { refused: 'server declined TLS' };
  return new Promise((resolve) => {
    const tls = connectTls({ servername: 'localhost', ...options, socket }, () => {
      resolve(negotiatedTls(tls));
      tls.destroy();
    });
    tls.once('error', (error: Error & { code?: string }) => {
      socket.destroy();
      resolve({ refused: error.code ?? error.message });
    });
  });
}

const PROTOCOL_VERSION_ALERT = { refused: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION' };
const HANDSHAKE_FAILURE_ALERT = { refused: 'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE' };

function tlsStream(client: Client): TLSSocket {
  const stream = client.connection.stream;
  if (!(stream instanceof TLSSocket)) throw new Error('the pg connection is not TLS');
  return stream;
}

describe.runIf(enabled)('local Postgres TLS (infra/compose.yml)', () => {
  let url: string;
  let ca: string;
  let certAlgorithm: string;
  let serverGroups: string[];

  beforeAll(async () => {
    url = requiredEnv('TLS_CHECK_DATABASE_URL');
    const caFile = requiredEnv('PGSSLROOTCERT');
    ca = readFileSync(caFile, 'utf8');
    certAlgorithm = readFileSync(join(dirname(caFile), 'algorithm'), 'utf8').trim();
    const client = new Client(postgresTlsConfig(url));
    await client.connect();
    try {
      const result = await client.query<{ ssl_groups: string }>('SHOW ssl_groups');
      serverGroups = (result.rows[0]?.ssl_groups ?? '').split(/[:/]/);
    } finally {
      await client.end();
    }
  });

  describe('a node-postgres client configured with postgresTlsConfig', () => {
    let client: Client;
    beforeAll(async () => {
      client = new Client(postgresTlsConfig(url));
      await client.connect();
    });
    afterAll(() => client.end());

    it('negotiates TLS 1.3 with X25519MLKEM768', () => {
      expect(negotiatedTls(tlsStream(client))).toEqual({
        protocol: 'TLSv1.3',
        group: 'X25519MLKEM768',
      });
    });

    it('is reported as TLS 1.3 by the server (pg_stat_ssl)', async () => {
      const { rows } = await client.query<{ ssl: boolean; version: string }>(
        'SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()',
      );
      expect(rows).toEqual([{ ssl: true, version: 'TLSv1.3' }]);
    });

    it('verified a server certificate of the configured algorithm', () => {
      const stream = tlsStream(client);
      expect(stream.authorized).toBe(true);
      expect(stream.getPeerX509Certificate()?.publicKey.asymmetricKeyType).toBe(
        KEY_TYPES[certAlgorithm],
      );
    });
  });

  it('refuses a connection without TLS (pg_hba.conf has only hostssl)', async () => {
    const plain = new Client({ connectionString: postgresTlsConfig(url).connectionString });
    await expect(plain.connect()).rejects.toThrow(/no encryption/);
  });

  it('gives an unconfigured Node 26 client X25519MLKEM768 (OpenSSL 3.5 defaults)', async () => {
    await expect(handshake({ ca })).resolves.toEqual({
      protocol: 'TLSv1.3',
      group: 'X25519MLKEM768',
    });
  });

  it('picks X25519MLKEM768 even when the client prefers X25519 (server group tuples)', async () => {
    await expect(handshake({ ca, ecdhCurve: 'X25519:X25519MLKEM768' })).resolves.toEqual({
      protocol: 'TLSv1.3',
      group: 'X25519MLKEM768',
    });
  });

  it.each(['MLKEM1024', 'MLKEM768'] as const)('negotiates pure %s when listed', async (group) => {
    await expect(handshake(secureTlsOptions({ ca, groups: [group] }))).resolves.toEqual(
      serverGroups.includes(group) ? { protocol: 'TLSv1.3', group } : HANDSHAKE_FAILURE_ALERT,
    );
  });

  it('refuses a TLS 1.2 client', async () => {
    await expect(handshake({ ca, maxVersion: 'TLSv1.2' })).resolves.toEqual(PROTOCOL_VERSION_ALERT);
  });

  it('refuses a client with only NIST classical groups', async () => {
    await expect(handshake({ ca, ecdhCurve: 'P-256:P-384' })).resolves.toEqual(
      HANDSHAKE_FAILURE_ALERT,
    );
  });

  // X25519 is listed only for the management app (sqlx is pinned to rustls+ring, no ML-KEM).
  // A post-quantum-only server (POSTGRES_SSL_GROUPS without /X25519) refuses it.
  it('accepts an X25519-only client only while the server lists the X25519 fallback', async () => {
    await expect(handshake({ ca, ecdhCurve: 'X25519' })).resolves.toEqual(
      serverGroups.includes('X25519')
        ? { protocol: 'TLSv1.3', group: 'X25519' }
        : HANDSHAKE_FAILURE_ALERT,
    );
  });
});
