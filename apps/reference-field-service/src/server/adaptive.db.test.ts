import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { postgresStorageSql } from '@adaptive/server/storage/postgres';
import { describe, expect, it } from 'vitest';

import { fakeRuntime } from '../test/adaptive-env.ts';
import { actorFor, useSeededDatabase } from '../test/db.ts';
import { adaptive, trustedContextFor } from './adaptive.ts';
import { getPool } from './db/client.ts';
import { USERS } from './db/seed-data.ts';

useSeededDatabase();

const FIXTURES = fileURLToPath(new URL('../../../../protocol/fixtures/', import.meta.url));

async function fixtures(kind: 'valid' | 'invalid'): Promise<[string, unknown][]> {
  const dir = `${FIXTURES}${kind}/job.beforeComplete@1.0.0.input/`;
  const expectations: { invalid: Record<string, { stage: string }> } = JSON.parse(
    await readFile(`${FIXTURES}expectations.json`, 'utf8'),
  );
  const names = (await readdir(dir)).filter(
    (name) =>
      // Inputs rejected before the schema stage (size, depth) aren't schema cases.
      kind === 'valid' ||
      expectations.invalid[`invalid/job.beforeComplete@1.0.0.input/${name}`]?.stage === 'schema',
  );
  return Promise.all(
    names.map(async (name): Promise<[string, unknown]> => [
      name,
      JSON.parse(await readFile(`${dir}${name}`, 'utf8')),
    ]),
  );
}

describe('Adaptive contract', () => {
  it('matches the committed contract file (run `mise run refapp:contract` after changes)', async () => {
    const file = fileURLToPath(
      new URL('../../adaptive/contracts/fieldservice.contract.json', import.meta.url),
    );
    expect(await adaptive.checkContract(file)).toMatchObject({ upToDate: true });
  });

  it('keeps feature storage in its own schema, created by migration 0005', async () => {
    const migration = await readFile(
      new URL('../../migrations/0005_adaptive_feature_storage.sql', import.meta.url),
      'utf8',
    );
    // Exactly the adapter's DDL, so the table is what the SDK expects.
    expect(migration).toContain(postgresStorageSql({ schema: 'adaptive' }));
    const { rows } = await getPool().query<{ table: string | null }>(
      "SELECT to_regclass('adaptive.feature_storage')::text AS table",
    );
    expect(rows).toEqual([{ table: 'adaptive.feature_storage' }]);
  });

  it('declares one slot, one resource, one action and one guard hook, with no schema warnings', () => {
    const { bundle, warnings } = adaptive.exportContract();
    expect(Object.keys(bundle.slots)).toEqual(['job.details.sidebar']);
    expect(Object.keys(bundle.resources)).toEqual(['jobs.get']);
    expect(bundle.actions['jobs.recordInspection']).toMatchObject({
      version: '1.0.0',
      permissions: ['inspections.write'],
    });
    expect(bundle.hooks['job.beforeComplete']).toMatchObject({
      version: '1.0.0',
      mode: 'guard',
      failurePolicy: 'deny',
      deadlineMs: 100,
    });
    expect(warnings).toEqual([]);
  });

  it('validates job.beforeComplete input exactly like the protocol reference schema', async () => {
    const context = trustedContextFor(await actorFor(USERS.acmeTech1));
    const outcomes = async (inputs: [string, unknown][]) => {
      const results: Record<string, string> = {};
      for (const [name, input] of inputs) {
        // oxlint-disable-next-line no-await-in-loop -- one fixture at a time
        const decision = await adaptive.evaluateGuard('job.beforeComplete', input, { context });
        results[name] =
          decision.outcome === 'unavailable' ? decision.unavailable.kind : decision.outcome;
      }
      return results;
    };
    const valid = await fixtures('valid');
    expect(await outcomes(valid)).toEqual(
      Object.fromEntries(valid.map(([name]) => [name, 'allowed'])),
    );
    expect(fakeRuntime.calls.length).toBe(valid.length);
    const invalid = await fixtures('invalid');
    expect(await outcomes(invalid)).toEqual(
      Object.fromEntries(invalid.map(([name]) => [name, 'invalid_input'])),
    );
    // Invalid input never leaves the app.
    expect(fakeRuntime.calls.length).toBe(valid.length);
  });

  it('sends the external tenant id and the membership role as the trusted context', async () => {
    const actor = await actorFor(USERS.birchSupervisor);
    const context = trustedContextFor(actor);
    expect(context).toEqual({
      tenantId: 'tenant-b',
      actor: { id: USERS.birchSupervisor.id, roles: ['supervisor'] },
      // The app's own actor for its resolvers; the SDK never sends it to the runtime.
      host: actor,
    });
  });
});
