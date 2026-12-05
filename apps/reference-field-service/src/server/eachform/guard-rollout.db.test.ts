// Rollout steps of a guard enforced through a fleet (ADR-0021): staging, readiness, refused and
// successful activation (stays blocked, with the reasons), suspension, the audit events and the
// operator CLI, against two signing fake runtimes.
import { guardSetDigest } from '@eachform/server';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { useSeededDatabase } from '../../test/db.ts';
import { fleet } from '../../test/eachform-env.ts';
import { getDb } from '../db/client.ts';
import { guardEnforcementEvents } from '../db/schema.ts';
import { TENANTS } from '../db/seed-data.ts';
import { ENFORCED_HOOK } from './guard-enforcement.ts';
import { runGuardRollout } from './guard-rollout-cli.ts';
import { activate, attest, stage, status, suspend } from './guard-rollout.ts';

useSeededDatabase();

// A developer's .env may name a Studio broker; these steps report nowhere (reporting has its own
// tests in guard-rollout-report.db.test.ts).
const STUDIO = ['EACHFORM_STUDIO_URL', 'EACHFORM_STUDIO_BROKER_TOKEN'] as const;
const saved = STUDIO.map((name) => process.env[name]);
beforeAll(() => {
  for (const name of STUDIO) Reflect.deleteProperty(process.env, name);
});
afterAll(() => {
  STUDIO.forEach((name, index) => {
    const value = saved[index];
    if (value !== undefined) process.env[name] = value;
  });
});

const R1 = [{ feature: 'installation-compliance', artifact: `sha256:${'11'.repeat(32)}` }];
const TARGET = { tenant: 'tenant-a', hook: ENFORCED_HOOK, operator: 'test' } as const;

function serve(guards = R1, generation = 3): void {
  for (const member of [fleet.a, fleet.b]) {
    member.generation = generation;
    member.attestation.guards = () => guards;
  }
}

async function events(): Promise<string[]> {
  const rows = await getDb()
    .select()
    .from(guardEnforcementEvents)
    .where(eq(guardEnforcementEvents.tenantId, TENANTS.acme.id))
    .orderBy(asc(guardEnforcementEvents.id));
  return rows.map((r) => `${r.event}/${r.state}`);
}

describe('guard rollout', () => {
  it('activates only when every member proves the candidate, else stays blocked', async () => {
    const db = getDb();
    serve(R1, 3);
    expect(await stage(db, TARGET, { generation: 3, guards: R1 })).toMatchObject({
      ok: true,
      state: 'staging',
    });
    // Nobody attested yet.
    expect(await activate(db, TARGET)).toEqual({
      ok: false,
      state: 'blocked',
      lines: [
        'activation of generation 3 refused: a has not attested readiness; b has not attested readiness',
      ],
    });
    // b's lease has ended: it does not attest.
    fleet.b.health = { state: 'expired' };
    const attested = await attest(db, TARGET);
    expect(attested.ok).toBe(false);
    expect(attested.lines).toContain(
      'b: refused: no readiness: HTTP 503 (authenticated: snapshot_expired)',
    );
    fleet.b.health = {};
    // b attests with too little lease left for the activation's margin.
    fleet.b.attestation.leaseNotAfter = Math.floor(Date.now() / 1000) + 30;
    expect((await attest(db, TARGET)).ok).toBe(true);
    const short = await activate(db, TARGET);
    expect(short.lines[0]).toMatch(
      /^activation of generation 3 refused: b the lease ends in \d+ s \(min 60 s\)$/,
    );
    // Readiness older than the activation's maximum age.
    fleet.b.attestation.leaseNotAfter = Math.floor(Date.now() / 1000) + 3600;
    expect((await attest(db, TARGET)).ok).toBe(true);
    const old = await activate(db, TARGET, { nowMs: Date.now() + 200_000 });
    expect(old.lines[0]).toMatch(
      /^activation of generation 3 refused: a attestation is 20\d s old \(max 120 s\); b attestation is 20\d s old \(max 120 s\)$/,
    );
    const ok = await activate(db, TARGET);
    expect(ok).toEqual({
      ok: true,
      state: 'open',
      lines: [
        `activated generation 3 guard set ${guardSetDigest(R1)} (fleet a,b ready for tenant-a)`,
      ],
    });
    const { enforcement, readiness } = await status(db, TARGET);
    expect(enforcement).toMatchObject({
      state: 'open',
      generation: 3,
      guardSet: guardSetDigest(R1),
      candidateGuardSet: null,
      message: null,
    });
    expect(readiness.map((r) => [r.member, r.instance, r.generation])).toEqual([
      ['a', fleet.a.attestation.instance, 3],
      ['b', fleet.b.attestation.instance, 3],
    ]);
    expect(await events()).toEqual([
      'staged/staging',
      'activation_refused/blocked',
      'attested/blocked',
      'attest_refused/blocked',
      'attested/blocked',
      'attested/blocked',
      'activation_refused/blocked',
      'attested/blocked',
      'attested/blocked',
      'activation_refused/blocked',
      'activated/open',
    ]);
  });

  it('refuses a kill switch deny, a stale generation and a candidate that is not newer', async () => {
    const db = getDb();
    serve(R1, 3);
    await stage(db, TARGET, { generation: 3, guards: R1 });
    fleet.a.attestation.killSwitchDeny = true;
    fleet.b.generation = 2;
    const attested = await attest(db, TARGET);
    expect(attested.lines).toEqual([
      'a: refused: the kill switch denies the hook on this member',
      'b: refused: generation 2 is older than the required 3',
    ]);
    fleet.a.attestation.killSwitchDeny = false;
    fleet.b.generation = 3;
    await attest(db, TARGET);
    expect((await activate(db, TARGET)).ok).toBe(true);
    expect(await stage(db, TARGET, { generation: 3, guards: R1 })).toEqual({
      ok: false,
      state: 'open',
      lines: ['refused: generation 3 is not higher than the active floor 3'],
    });
  });

  it('suspends offline (database only) and needs a new stage to reopen', async () => {
    const db = getDb();
    fleet.a.outage = 'unreachable';
    fleet.b.outage = 'unreachable';
    expect(await suspend(db, TARGET, 'incident 42')).toEqual({
      ok: true,
      state: 'suspended',
      lines: ['suspended: incident 42'],
    });
    expect(await activate(db, TARGET)).toEqual({
      ok: false,
      state: 'suspended',
      lines: ['nothing staged (state suspended)'],
    });
    expect(await events()).toEqual(['suspended/suspended']);
  });

  it('runs the steps from the CLI', async () => {
    serve(R1, 3);
    const lines: string[] = [];
    const out = {
      log: (line: string) => lines.push(line),
      error: (line: string) => lines.push(line),
    };
    const run = (...args: string[]) =>
      runGuardRollout([...args, '--tenant', 'tenant-a', '--operator', 'ops'], out);
    expect(
      await run(
        'stage',
        '--generation',
        '3',
        '--guard',
        `installation-compliance=${R1[0]?.artifact}`,
      ),
    ).toBe(0);
    expect(await run('attest')).toBe(0);
    expect(await run('activate', '--max-age-s', '60')).toBe(0);
    expect(lines.at(-1)).toBe('state: open');
    expect(await run('suspend', '--reason', 'incident 7')).toBe(0);
    expect(await run('activate')).toBe(1);
    expect(await run('stage', '--generation', '3', '--guard', 'nope')).toBe(2);
    expect(lines.at(-1)).toBe('--guard nope: expected <feature>=sha256:<64 hex>');
    expect(await runGuardRollout(['status'], out)).toBe(2);
    expect(await run('status')).toBe(0);
    expect(JSON.parse(lines.at(-1) ?? '{}')).toMatchObject({
      enforcement: { state: 'suspended', message: 'suspended: incident 7' },
    });
    expect(
      await run(
        'check-receipt',
        '--member',
        'a',
        '--receipt',
        'v1.x.y',
        '--request',
        'r',
        '--trace',
        't',
      ),
    ).toBe(1);
    expect(lines.at(-1)).toBe('refused: enforcement is suspended');
  });
});
