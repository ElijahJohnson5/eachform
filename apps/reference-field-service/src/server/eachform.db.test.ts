import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { postgresStorageSql } from '@eachform/server/storage/postgres';
import { describe, expect, it } from 'vitest';

import { actorFor, useSeededDatabase } from '../test/db.ts';
import { fakeRuntime } from '../test/eachform-env.ts';
import { getPool } from './db/client.ts';
import { USERS } from './db/seed-data.ts';
import { eachform, trustedContextFor } from './eachform.ts';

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

describe('Eachform contract', () => {
  it('matches the committed contract file (run `mise run refapp:contract` after changes)', async () => {
    const file = fileURLToPath(
      new URL('../../eachform/contracts/fieldservice.contract.json', import.meta.url),
    );
    expect(await eachform.checkContract(file)).toMatchObject({ upToDate: true });
  });

  it('matches the committed capability catalog, with nothing left unexplained', async () => {
    const file = fileURLToPath(
      new URL('../../eachform/contracts/fieldservice.catalog.json', import.meta.url),
    );
    expect(await eachform.checkCatalog(file)).toMatchObject({ upToDate: true });
    const { catalog } = eachform.exportCatalog();
    const authorable = Object.entries(catalog.capabilities)
      .filter(([, capability]) => capability?.authorable)
      .map(([id]) => id);
    expect(authorable.toSorted()).toEqual([
      'action:jobs.addInternalNote',
      'action:jobs.recordInspection',
      'hook:job.beforeComplete',
      'navigation:custom.page',
      'pageSurface:custom.page',
      'resource:jobs.get',
      'resource:jobs.list',
      // Panels on the job page (Studio "Add something here"), through its access class.
      'slot:job.details.sidebar',
    ]);
    expect(catalog.capabilities['action:jobs.addInternalNote']?.effect).toMatchObject({
      idempotency: 'key',
      transactional: false,
    });
    // Actions are authorable since ADR-0018; recording an inspection is offered to plans since
    // ADR-0026 (the checklist workflow of Installation Compliance), with its permission.
    // The completion hook takes deny-only plan rules (ADR-0022) without a permission of its own.
    expect(catalog.capabilities['action:jobs.recordInspection']?.permissions).toEqual([
      'inspections.write',
    ]);
    expect(catalog.capabilities['hook:job.beforeComplete']?.permissions).toEqual([]);
    expect(catalog.diagnostics).toEqual([]);
  });

  it('keeps feature storage in its own schema, created by migrations 0005 and 0006', async () => {
    const dir = new URL('../../migrations/', import.meta.url);
    const created = await readFile(new URL('0005_adaptive_feature_storage.sql', dir), 'utf8');
    const renamed = await readFile(new URL('0006_eachform_storage_schema.sql', dir), 'utf8');
    // Exactly the adapter's DDL under the schema's first name, then renamed to the SDK default,
    // so the table is what the SDK expects.
    expect(created).toContain(
      postgresStorageSql({ schema: 'eachform' }).replaceAll('"eachform"', '"adaptive"'),
    );
    expect(renamed).toContain('ALTER SCHEMA "adaptive" RENAME TO "eachform";');
    const { rows } = await getPool().query<{ table: string | null }>(
      "SELECT to_regclass('eachform.feature_storage')::text AS table",
    );
    expect(rows).toEqual([{ table: 'eachform.feature_storage' }]);
  });

  it('declares one slot, one page surface, two resources, two actions and one guard hook, with no schema warnings', () => {
    const { bundle, warnings } = eachform.exportContract();
    expect(Object.keys(bundle.slots)).toEqual(['job.details.sidebar']);
    expect(Object.keys(bundle.pageSurfaces ?? {})).toEqual(['custom.page']);
    expect(Object.keys(bundle.resources).toSorted()).toEqual(['jobs.get', 'jobs.list']);
    expect(bundle.actions['jobs.recordInspection']).toMatchObject({
      version: '1.0.0',
      permissions: ['inspections.write'],
    });
    expect(bundle.actions['jobs.addInternalNote']).toMatchObject({
      version: '1.0.0',
      permissions: ['jobs.notes.write'],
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
        const decision = await eachform.evaluateGuard('job.beforeComplete', input, { context });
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
