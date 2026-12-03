import { validateValue } from '@adaptive/protocol';
import type { SlotResponse } from '@adaptive/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { featureStorage } from './server.ts';
import { collectionKeys } from './storage/keys.ts';
import {
  APP_ID,
  BUTTON,
  ENVIRONMENT,
  FEATURE,
  FORM,
  INSPECTIONS,
  INSTALLED,
  PANEL_ID,
  SLOT,
  STORAGE,
  TENANT_A,
  TENANT_B,
  TREE,
  browserPost,
  formPanel,
  phase2Fixture,
} from './test-phase2.ts';
import type { Phase2Fixture } from './test-phase2.ts';

let f: Phase2Fixture;

beforeEach(async () => {
  f = await phase2Fixture();
});

afterEach(async () => {
  await f.close();
});

async function slotPanels(slotContext: Record<string, unknown> = { jobId: 'job_1' }) {
  const response = await f.server.handleSlotRequest(
    browserPost('/api/adaptive/slots', { slot: SLOT, slotContext }),
  );
  expect(response.status).toBe(200);
  const body: SlotResponse = JSON.parse(await response.text());
  // Every answer is a canonical slot-response, whatever the panels hold.
  validateValue('slot-response', body);
  return body.panels;
}

function dropReasons(): unknown[] {
  return f.capture.events
    .filter((event) => event.event === 'adaptive.slot.panel_dropped')
    .map((event) => event.fields['reason']);
}

describe('record data sources', () => {
  it('binds a missing record as null', async () => {
    const [panel] = await slotPanels();
    expect(panel?.data).toEqual({ job: { id: 'job_1', status: 'in_progress' }, inspection: null });
    expect(panel?.tree).toEqual(TREE);
    expect(Object.keys(panel ?? {}).toSorted()).toEqual([
      'data',
      'diagnosticId',
      'feature',
      'panelId',
      'tree',
    ]);
  });

  it('binds the whole stored record: system fields and body', async () => {
    const version = await f.seed({ photos: true, wiring: false });
    const [panel] = await slotPanels();
    expect(panel?.data['inspection']).toEqual({
      id: 'job_1',
      version,
      createdAt: expect.stringMatching(/Z$/),
      updatedAt: expect.stringMatching(/Z$/),
      updatedBy: 'seed',
      body: { photos: true, wiring: false },
    });
  });

  it('reads only the trusted tenant: the same id in another tenant is invisible', async () => {
    await f.seed({ photos: true, wiring: true }, { tenantId: TENANT_B.tenantId });
    const [panel] = await slotPanels();
    expect(panel?.data['inspection']).toBeNull();
    f.session = TENANT_B;
    const [other] = await slotPanels();
    expect(other?.data['inspection']).toMatchObject({ body: { photos: true, wiring: true } });
    expect(f.runtime.slotCalls.map((call) => call.context.tenantId)).toEqual([
      TENANT_A.tenantId,
      TENANT_B.tenantId,
    ]);
  });

  it("reads only the panel's feature: another feature's record is invisible", async () => {
    await f.seed({ photos: true, wiring: true }, { feature: 'other-feature' });
    const [panel] = await slotPanels();
    expect(panel?.data['inspection']).toBeNull();
  });

  it('serves nothing when the installation grants no collection (the runtime withholds it)', async () => {
    f.runtime.panels = () => [{ ...INSTALLED, grantedCollections: [] }];
    expect(await slotPanels()).toEqual([]);
    const { grantedCollections: _granted, ...withoutGrants } = INSTALLED;
    f.runtime.panels = () => [withoutGrants];
    expect(await slotPanels()).toEqual([]);
    expect(f.resolveJob).not.toHaveBeenCalled();
  });

  it('serves nothing for a slot value that is not a record id (the runtime withholds it)', async () => {
    expect(await slotPanels({ jobId: 'job 1' })).toEqual([]);
    expect(f.resolveJob).not.toHaveBeenCalled();
  });

  it('refuses a resolution whose collections do not match its record reads (503)', async () => {
    f.runtime.panels = () => [formPanel('job_1', { collections: undefined })];
    const response = await f.server.handleSlotRequest(
      browserPost('/api/adaptive/slots', { slot: SLOT, slotContext: { jobId: 'job_1' } }),
    );
    // The fake validates its own answer like the SDK does: it cannot even send this.
    expect(response.status).toBe(503);
    expect(f.resolveJob).not.toHaveBeenCalled();
  });

  it('drops only that panel when storage fails, never partial data', async () => {
    f.runtime.panels = () => [
      INSTALLED,
      {
        feature: 'other-feature',
        panelId: 'hello',
        tree: { protocol: 1, data: {}, root: { type: 'text', value: 'hi' } },
        data: {},
      },
    ];
    f.storage.failNext = 'get';
    const panels = await slotPanels();
    expect(panels.map((panel) => panel.feature)).toEqual(['other-feature']);
    expect(dropReasons()).toEqual(['record_read_failed']);
  });

  it('drops the panel for a stored record that is not an SDK envelope (corrupt_record)', async () => {
    await slotPanels(); // registers the collection
    const key = collectionKeys(
      { appId: APP_ID, environment: ENVIRONMENT },
      TENANT_A.tenantId,
      FEATURE,
      'inspections',
    ).record('job_1');
    await f.storage.inner.commit([
      {
        key,
        value: new TextEncoder().encode(JSON.stringify({ id: 'job_1', body: {} })),
        expectedVersion: null,
      },
    ]);
    expect(await slotPanels()).toEqual([]);
    expect(
      f.capture.events.find((event) => event.fields['reason'] === 'record_read_failed'),
    ).toMatchObject({ fields: { detail: 'corrupt_record' } });
  });

  it('keeps serving records written by a newer additive version after a rollback', async () => {
    await slotPanels(); // version 1 is registered first
    const v2 = {
      ...INSPECTIONS,
      version: 2,
      record: {
        ...INSPECTIONS.record,
        properties: { ...INSPECTIONS.record.properties, inspector: { type: 'string' as const } },
      },
    };
    const service = featureStorage(f.server);
    await service
      ?.featureStore(TENANT_A, {
        id: FEATURE,
        storage: { protocol: 1, collections: { inspections: v2 } },
      })
      .collection('inspections')
      .save('job_1', { photos: true, wiring: true, inspector: 'ana' }, { expectedVersion: null });
    // The feature is rolled back: the runtime serves version 1 again.
    const [panel] = await slotPanels();
    expect(panel?.data['inspection']).toMatchObject({
      body: { photos: true, wiring: true, inspector: 'ana' },
    });
    expect(dropReasons()).toEqual([]);
  });

  it('drops the panel for an incompatible collection version', async () => {
    // A record written under version 1 records it in the tenant's registry (a render alone does not).
    await f.seed({ photos: true, wiring: true });
    const changed = { ...INSPECTIONS, maxRecordsPerTenant: 5 }; // same version, other definition
    f.runtime.panels = () => [
      { ...INSTALLED, storage: { protocol: 1, collections: { inspections: changed } } },
    ];
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['invalid_collection']);
  });

  it('drops record panels without a storage adapter', async () => {
    await f.close();
    f = await phase2Fixture({ server: { storage: undefined } });
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['storage_not_configured']);
  });

  it('counts record reads against the per-request budget', async () => {
    await f.close();
    f = await phase2Fixture({
      server: { slotRoute: { allowedOrigins: ['http://app.test'], maxResourceCallsPerRequest: 1 } },
    });
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['resource_budget_exceeded']);
  });

  it('refuses a resolution with more than 4 record sources (503)', async () => {
    const data = Object.fromEntries(
      ['a', 'b', 'c', 'd', 'e'].map((key) => [
        key,
        { record: { collection: 'inspections', id: { bind: 'slot.jobId' } } },
      ]),
    );
    f.runtime.panels = () => [
      {
        feature: FEATURE,
        panelId: PANEL_ID,
        tree: { protocol: 1, data, root: { type: 'text', value: 'x' } },
        storage: STORAGE,
        grantedCollections: ['inspections'],
      },
    ];
    const response = await f.server.handleSlotRequest(
      browserPost('/api/adaptive/slots', { slot: SLOT, slotContext: { jobId: 'job_1' } }),
    );
    expect(response.status).toBe(503);
  });
});

describe('action references in panels', () => {
  it('drops a panel whose button names an action the slot does not allowlist', async () => {
    await f.close();
    f = await phase2Fixture({ slotActions: ['jobs.recordInspection'] });
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['action_not_allowed_in_slot']);
    expect(f.resolveJob).not.toHaveBeenCalled();
  });

  it("drops a panel whose form's thenAction is not allowlisted", async () => {
    await f.close();
    f = await phase2Fixture({ slotActions: ['jobs.requestReview'] });
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['action_not_allowed_in_slot']);
  });

  it('drops a panel whose action version differs from the registered one', async () => {
    f.runtime.panels = () => [{ ...INSTALLED, actionVersions: { 'jobs.requestReview': '2.0.0' } }];
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['action_version_mismatch']);
  });

  it('renders buttons and forms whose actions are allowlisted, without running them', async () => {
    const [panel] = await slotPanels();
    expect(JSON.stringify(panel?.tree)).toContain(BUTTON.id);
    expect(JSON.stringify(panel?.tree)).toContain(FORM.id);
    expect(f.runRecord).not.toHaveBeenCalled();
    expect(f.runReview).not.toHaveBeenCalled();
  });
});
