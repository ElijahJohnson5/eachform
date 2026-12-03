import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createServer } from 'node:tls';
import type { ConnectionOptions, Server, TlsOptions } from 'node:tls';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestPki, listeningPort } from './test-pki.ts';
import type { TestPki } from './test-pki.ts';
import { negotiatedTls, postgresTlsConfig, secureTlsOptions } from './tls.ts';
import type { NegotiatedTls, SecureTlsInput } from './tls.ts';

describe('secureTlsOptions', () => {
  it('pins TLS 1.3, the hybrid group and certificate verification by default', () => {
    expect(secureTlsOptions()).toEqual({
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ecdhCurve: 'X25519MLKEM768',
      rejectUnauthorized: true,
    });
  });

  it('passes a CA through and accepts pure ML-KEM groups', () => {
    const options = secureTlsOptions({ ca: ['a', 'b'], groups: ['MLKEM1024', 'X25519MLKEM768'] });
    expect(options.ca).toEqual(['a', 'b']);
    expect(options.ecdhCurve).toBe('MLKEM1024:X25519MLKEM768');
  });

  it('rejects classical or empty group lists', () => {
    const classical: unknown = { groups: ['X25519'] };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a caller bypassing the types
    expect(() => secureTlsOptions(classical as SecureTlsInput)).toThrow(TypeError);
    expect(() => secureTlsOptions({ groups: [] })).toThrow(TypeError);
  });
});

describe('postgresTlsConfig', () => {
  let dir: string;
  let caFile: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'adaptive-tls-'));
    caFile = join(dir, 'ca.crt');
    writeFileSync(caFile, 'CA PEM');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('moves sslmode=verify-full and sslrootcert from the URL into ssl options', () => {
    const config = postgresTlsConfig(
      `postgres://app:pw@127.0.0.1:5432/app?sslmode=verify-full&sslrootcert=${caFile}&application_name=x`,
    );
    expect(config.connectionString).toBe('postgres://app:pw@127.0.0.1:5432/app?application_name=x');
    expect(config.ssl).toEqual({ ...secureTlsOptions(), ca: 'CA PEM' });
  });

  it('requires TLS even without TLS parameters, with Node public roots or the given CA', () => {
    expect(postgresTlsConfig('postgres://db.example/app').ssl).toEqual(secureTlsOptions());
    expect(postgresTlsConfig('postgres://db.example/app', { ca: 'X' }).ssl.ca).toBe('X');
  });

  it.each(['disable', 'allow', 'prefer', 'require', 'verify-ca', 'no-verify'])(
    'rejects sslmode=%s',
    (mode) => {
      expect(() => postgresTlsConfig(`postgres://db/app?sslmode=${mode}`)).toThrow(TypeError);
    },
  );

  it.each(['ssl=false', 'sslcert=/c', 'sslkey=/k', 'sslnegotiation=direct', 'uselibpqcompat=true'])(
    'rejects %s instead of letting it override the ssl options',
    (parameter) => {
      expect(() => postgresTlsConfig(`postgres://db/app?${parameter}`)).toThrow(TypeError);
    },
  );

  it('never echoes the URL (it carries the password) in errors', () => {
    expect(() => postgresTlsConfig('postgres://app:secret-pw@db/app?sslmode=disable')).toThrow(
      /^(?!.*secret-pw)/,
    );
  });
});

/** A TLS server on loopback that accepts one handshake and closes. */
async function startTlsServer(pki: TestPki, options: TlsOptions): Promise<Server> {
  const server = createServer({ cert: pki.cert, key: pki.key, ...options }, (socket) =>
    socket.end(),
  );
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

function handshake(server: Server, options: ConnectionOptions): Promise<NegotiatedTls> {
  const port = listeningPort(server);
  return new Promise((resolve, reject) => {
    const socket = connect({ ...options, host: '127.0.0.1', port, servername: 'localhost' }, () => {
      resolve(negotiatedTls(socket));
      socket.end();
    });
    socket.on('error', reject);
  });
}

describe.each(['ecdsa-p256', 'ml-dsa-65'] as const)(
  'a client with secureTlsOptions (%s)',
  (alg) => {
    const pki = createTestPki(alg);
    const servers: Server[] = [];
    const start = async (options: TlsOptions = {}) => {
      const server = await startTlsServer(pki, options);
      servers.push(server);
      return server;
    };
    afterAll(() => {
      for (const server of servers) server.close();
    });

    it('negotiates TLS 1.3 with X25519MLKEM768 against a default Node server', async () => {
      const server = await start();
      await expect(handshake(server, secureTlsOptions({ ca: pki.ca }))).resolves.toEqual({
        protocol: 'TLSv1.3',
        group: 'X25519MLKEM768',
      });
    });

    it('uses pure ML-KEM when asked and the server allows it', async () => {
      // OpenSSL 3.5's default server group list has no pure ML-KEM; the server must opt in.
      const server = await start({ ecdhCurve: 'X25519MLKEM768:MLKEM1024' });
      const options = secureTlsOptions({ ca: pki.ca, groups: ['MLKEM1024'] });
      await expect(handshake(server, options)).resolves.toMatchObject({ group: 'MLKEM1024' });
    });

    it('refuses a TLS 1.2-only server', async () => {
      const server = await start({ maxVersion: 'TLSv1.2' });
      await expect(handshake(server, secureTlsOptions({ ca: pki.ca }))).rejects.toMatchObject({
        code: 'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION',
      });
    });

    it('refuses a server with only classical groups', async () => {
      const server = await start({ ecdhCurve: 'X25519:P-256:P-384' });
      await expect(handshake(server, secureTlsOptions({ ca: pki.ca }))).rejects.toMatchObject({
        code: 'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE',
      });
    });

    it('refuses a server whose certificate is not from the given CA', async () => {
      const server = await start();
      const other = createTestPki(alg);
      await expect(handshake(server, secureTlsOptions({ ca: other.ca }))).rejects.toThrow(
        /certificate signature failure/, // same CA name, different key
      );
    });
  },
);
