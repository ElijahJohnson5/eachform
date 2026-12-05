// The inspection checklist end to end inside the app, with the feature's real UI tree and
// storage served by the SDK's fake runtime: the submit route stores the answers in Postgres
// feature storage and runs jobs.recordInspection, which writes the host's checklist record; the
// guard snapshot only ever reflects the host record.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import type { FeatureStorage, UiNode, UiTree } from '@eachform/protocol';
import { ActionError } from '@eachform/server';
import { describe, expect, it } from 'vitest';

import { POST as submitRoute } from '../../../app/api/eachform/[...eachform]/route.ts';
import { actorFor, useSeededDatabase } from '../../test/db.ts';
import { fakeRuntime } from '../../test/eachform-env.ts';
import { listActionAudit } from '../audit/action-audit.ts';
import { getDb, getPool } from '../db/client.ts';
import { JOBS, USERS } from '../db/seed-data.ts';
import { recordInspectionAction, trustedContextFor } from '../eachform.ts';
import { completeJob } from '../jobs/complete-job.ts';
import { readJobEvidence } from '../jobs/evidence.ts';

useSeededDatabase();

const FEATURE_DIR = new URL(
  '../../../../../examples/features/installation-compliance/',
  import.meta.url,
);
const readJson = async (path: string): Promise<unknown> =>
  JSON.parse(await readFile(new URL(path, FEATURE_DIR), 'utf8'));
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the bundle script validates them
const TREE = (await readJson('ui/inspection-panel.json')) as UiTree;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the bundle script validates them
const STORAGE = (await readJson('storage.json')) as FeatureStorage;
// tenant-a's installation grants the collection (ADR-0012: absent = no access), like eachform.local.json.
const PANEL = {
  feature: 'installation-compliance',
  panelId: 'inspection-panel',
  storage: STORAGE,
  grantedCollections: ['inspections'],
};

const HIGH = JOBS.acmeCommercialHigh;
// The app's configured origin (APP_ORIGIN, as src/server/eachform.ts reads it).
const ORIGIN = process.env['APP_ORIGIN'] ?? 'http://localhost:3000';
const ALL = { panelsSecured: true, wiringChecked: true, labelsApplied: true };

/** The tree with the form's `thenAction` removed: a feature that only stores answers. */
function withoutAction(tree: UiTree): UiTree {
  const strip = (node: UiNode): UiNode => {
    if (node.type === 'form') {
      const { thenAction: _dropped, ...saveOnly } = node.submit;
      return { ...node, submit: saveOnly };
    }
    return node.type === 'stack' ? { ...node, children: node.children.map(strip) } : node;
  };
  return { ...tree, root: strip(tree.root) };
}

/** A browser-shaped submit of the inspection form for `jobId`, as the user of `token`. */
async function submit(
  token: string,
  jobId: string,
  values: Record<string, unknown>,
  expectedVersion: number | null,
): Promise<{ status: number; body: unknown }> {
  const response = await submitRoute(
    new Request(`${ORIGIN}/api/eachform/submit`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        origin: ORIGIN,
        'sec-fetch-site': 'same-origin',
        'x-eachform-request': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        slot: 'job.details.sidebar',
        slotContext: { jobId },
        feature: PANEL.feature,
        panelId: PANEL.panelId,
        formId: 'inspection',
        values,
        expectedVersion,
        idempotencyKey: randomBytes(16).toString('hex'),
      }),
    }),
  );
  return { status: response.status, body: await response.json() };
}

const checklistOf = async (jobId: string) =>
  (await readJobEvidence(getDb(), { id: jobId, tenantId: HIGH.tenantId })).checklist;

async function storedRecordKeys(): Promise<string[]> {
  const { rows } = await getPool().query<{ key: string }>(
    "SELECT key FROM eachform.feature_storage WHERE key LIKE '%/inspections/r/%' ORDER BY key",
  );
  return rows.map((row) => row.key);
}

/** The evidence the guard was asked about for the last completion. */
function lastGuardEvidence(): unknown {
  const input = fakeRuntime.calls.at(-1)?.input;
  return typeof input === 'object' && input !== null && 'evidence' in input
    ? input.evidence
    : undefined;
}

describe('the inspection checklist form', () => {
  it('stores the answers in feature storage and records the checklist through the action', async () => {
    fakeRuntime.panels = () => [{ ...PANEL, tree: TREE }];
    const { status, body } = await submit(
      USERS.acmeTech1.apiToken,
      HIGH.id,
      { ...ALL, notes: 'Inverter label replaced' },
      null,
    );
    expect(status).toBe(200);
    expect(body).toMatchObject({
      panel: {
        data: {
          job: { id: HIGH.id, checklistComplete: true },
          inspection: {
            id: HIGH.id,
            version: 1,
            updatedBy: USERS.acmeTech1.id,
            body: { ...ALL, notes: 'Inverter label replaced' },
          },
        },
      },
    });
    expect(await storedRecordKeys()).toEqual([
      `eachform/v1/fieldservice/development/tenant-a/installation-compliance/inspections/r/${HIGH.id}`,
    ]);
    expect(await checklistOf(HIGH.id)).toMatchObject({ completedBy: USERS.acmeTech1.id });
    const audit = await listActionAudit(getDb(), 'tenant-a', 'jobs.recordInspection');
    expect(audit).toMatchObject([
      {
        actorId: USERS.acmeTech1.id,
        outcome: 'succeeded',
        trigger: {
          feature: PANEL.feature,
          slot: 'job.details.sidebar',
          panelId: PANEL.panelId,
          kind: 'form',
          id: 'inspection',
        },
      },
    ]);
  });

  it('keeps partial answers as a draft: the checklist and the guard input stay incomplete', async () => {
    fakeRuntime.panels = () => [{ ...PANEL, tree: TREE }];
    const partial = { ...ALL, labelsApplied: false };
    expect((await submit(USERS.acmeTech1.apiToken, HIGH.id, partial, null)).status).toBe(200);
    expect(await checklistOf(HIGH.id)).toBeNull();
    await completeJob(await actorFor(USERS.acmeSupervisor), HIGH.id);
    expect(lastGuardEvidence()).toMatchObject({ checklistComplete: false });
  });

  it('never lets stored answers alone reach the guard: only the host record counts', async () => {
    // A feature that stores every answer as `true` but never calls the action.
    fakeRuntime.panels = () => [{ ...PANEL, tree: withoutAction(TREE) }];
    const { status, body } = await submit(USERS.acmeTech1.apiToken, HIGH.id, ALL, null);
    expect(status).toBe(200);
    expect(body).toMatchObject({ panel: { data: { inspection: { body: ALL } } } });
    expect(await checklistOf(HIGH.id)).toBeNull();
    expect(await listActionAudit(getDb(), 'tenant-a', 'jobs.recordInspection')).toEqual([]);
    await completeJob(await actorFor(USERS.acmeSupervisor), HIGH.id);
    expect(lastGuardEvidence()).toMatchObject({ checklistComplete: false });
  });

  it('refuses users who cannot work on the job, and stores nothing', async () => {
    fakeRuntime.panels = () => [{ ...PANEL, tree: TREE }];
    // tech2 isn't assigned; birch is another organization. jobs.get's own rule hides the job.
    for (const user of [USERS.acmeTech2, USERS.birchAdmin]) {
      // oxlint-disable-next-line no-await-in-loop -- one user at a time
      expect((await submit(user.apiToken, HIGH.id, ALL, null)).status).toBe(404);
    }
    expect(await storedRecordKeys()).toEqual([]);
    expect(await checklistOf(HIGH.id)).toBeNull();
  });
});

/** jobs.recordInspection for HIGH with every item confirmed, from host code. */
async function invoke(user: (typeof USERS)[keyof typeof USERS], idempotencyKey: string) {
  const actor = await actorFor(user);
  return recordInspectionAction.invoke(
    { jobId: HIGH.id, ...ALL },
    { context: trustedContextFor(actor), host: actor, idempotencyKey },
  );
}

describe('jobs.recordInspection', () => {
  it('runs once per idempotency key and audits the replay', async () => {
    const key = randomBytes(16).toString('hex');
    expect(await invoke(USERS.acmeTech1, key)).toEqual({ checklistComplete: true });
    expect(await invoke(USERS.acmeTech1, key)).toEqual({ checklistComplete: true });
    const audit = await listActionAudit(getDb(), 'tenant-a', 'jobs.recordInspection');
    expect(audit.map((row) => [row.outcome, row.idempotencyKey])).toEqual([
      ['succeeded', key],
      ['replayed', key],
    ]);
  });

  it('is denied, audited and writes nothing for a technician of another job', async () => {
    const error = await invoke(USERS.acmeTech2, randomBytes(16).toString('hex')).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ActionError);
    expect(error).toMatchObject({ code: 'action_denied', status: 403 });
    expect(await checklistOf(HIGH.id)).toBeNull();
    const audit = await listActionAudit(getDb(), 'tenant-a', 'jobs.recordInspection');
    expect(audit.map((row) => [row.outcome, row.code])).toEqual([['denied', 'action_denied']]);
  });
});
