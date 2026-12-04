import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  deriveAttestationKey,
  guardSetDigest,
  openAttestation,
  sealAttestation,
} from './attestation.ts';
import type { GuardSetMember } from './attestation.ts';

interface Vectors {
  readonly secret: string;
  readonly key: string;
  readonly tokens: readonly {
    readonly value: Readonly<Record<string, unknown>>;
    readonly token: string;
  }[];
  readonly guardSets: readonly {
    readonly members: readonly GuardSetMember[];
    readonly digest: string;
  }[];
}

const vectors: Vectors = JSON.parse(
  readFileSync(
    new URL('../../../protocol/fixtures/attestation/vectors.json', import.meta.url),
    'utf8',
  ),
);

describe('runtime attestations (shared vectors)', () => {
  const key = deriveAttestationKey(Buffer.from(vectors.secret, 'hex'));

  it('derives the attestation key', () => {
    expect(Buffer.from(key).toString('hex')).toBe(vectors.key);
  });

  it.each(vectors.tokens.map((t) => [String(t.value['kind']), t] as const))(
    'seals and opens a %s attestation',
    (_kind, { value, token }) => {
      expect(sealAttestation(key, value)).toBe(token);
      expect(openAttestation(key, token)).toEqual(value);
    },
  );

  it.each(vectors.guardSets.map((g) => [g.members.length, g] as const))(
    'digests a guard set of %i members',
    (_n, { members, digest }) => {
      expect(guardSetDigest(members)).toBe(digest);
      expect(guardSetDigest(members.toReversed())).toBe(digest);
    },
  );

  it('refuses another key, a changed body, a changed MAC and malformed tokens', () => {
    const [first] = vectors.tokens;
    if (!first) throw new Error('no vectors');
    const other = deriveAttestationKey(Buffer.alloc(32, 9));
    expect(openAttestation(other, first.token)).toBeUndefined();
    const forged = sealAttestation(other, { ...first.value, generation: 99 });
    const [, forgedBody] = forged.split('.');
    const [version, , mac] = first.token.split('.');
    expect(openAttestation(key, `${version}.${forgedBody}.${mac}`)).toBeUndefined();
    const flipped = `${first.token.slice(0, -1)}${first.token.endsWith('0') ? '1' : '0'}`;
    expect(openAttestation(key, flipped)).toBeUndefined();
    // Not canonical JSON, though correctly MACed.
    const loose = Buffer.from('{"b":1, "a":2}').toString('base64url');
    const looseMac = createHmac('sha256', key)
      .update('eachform-attestation-v1\n')
      .update(Buffer.from('{"b":1, "a":2}'))
      .digest('hex');
    expect(openAttestation(key, `v1.${loose}.${looseMac}`)).toBeUndefined();
    for (const bad of ['', 'v1', 'v2.e30.00', `${first.token}.x`, 'v'.repeat(5000)]) {
      expect(openAttestation(key, bad)).toBeUndefined();
    }
    expect(() => deriveAttestationKey(Buffer.alloc(31))).toThrow(TypeError);
  });
});
