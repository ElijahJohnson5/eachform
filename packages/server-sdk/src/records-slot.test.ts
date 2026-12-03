import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DraftSlotResponse } from './phase2-draft.ts';
import {
  BUTTON,
  FEATURE,
  FORM,
  INSPECTIONS,
  PANEL_ID,
  SLOT,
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
  const body: DraftSlotResponse = JSON.parse(await response.text());
  return body.panels;
}

function dropReasons(): unknown[] {
  return f.capture.events
    .filter((event) => event.event === 'adaptive.slot.panel_dropped')
    .map((event) => event.fields['reason']);
}

describe('record data sources', () => {
  it('binds a missing record as null and tells the form to create it', async () => {
    const [panel] = await slotPanels();
    expect(panel?.data).toEqual({ job: { id: 'job_1', status: 'in_progress' }, inspection: null });
    expect(panel?.forms).toEqual({ inspection: { expectedVersion: null } });
    expect(panel?.tree).toEqual(TREE);
  });

  it('binds the stored record body and its version', async () => {
    const version = await f.seed({ photos: true, wiring: false });
    const [panel] = await slotPanels();
    expect(panel?.data['inspection']).toEqual({ photos: true, wiring: false });
    expect(panel?.forms).toEqual({ inspection: { expectedVersion: version } });
  });

  it('reads only the trusted tenant: the same id in another tenant is invisible', async () => {
    await f.seed({ photos: true, wiring: true }, { tenantId: TENANT_B.tenantId });
    const [panel] = await slotPanels();
    expect(panel?.data['inspection']).toBeNull();
    f.session = TENANT_B;
    const [other] = await slotPanels();
    expect(other?.data['inspection']).toEqual({ photos: true, wiring: true });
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

  it('binds null for a record id the runtime could not substitute', async () => {
    f.runtime.panels = () => [
      formPanel('job_1', {
        data: {
          job: { resource: 'jobs.get', input: { jobId: 'job_1' } },
          inspection: { record: { collection: 'inspections', id: null } },
        },
      }),
    ];
    const [panel] = await slotPanels();
    expect(panel?.data['inspection']).toBeNull();
  });

  it('drops the panel when the feature does not declare the collection', async () => {
    f.runtime.panels = () => [formPanel('job_1', { collections: {} })];
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['collection_not_declared']);
    expect(f.resolveJob).not.toHaveBeenCalled();
  });

  it('drops only that panel when storage fails, never partial data', async () => {
    f.runtime.panels = () => [
      formPanel(),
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

  it('drops the panel for a stored record that fails the collection schema', async () => {
    await f.seed({ photos: 'yes' });
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['invalid_record']);
  });

  it('drops record panels without a storage adapter', async () => {
    await f.close();
    f = await phase2Fixture({ server: { storage: undefined } });
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['storage_not_configured']);
  });

  it('drops the panel for a collection schema that is not a closed object', async () => {
    f.runtime.panels = () => [
      formPanel('job_1', {
        collections: { inspections: { ...INSPECTIONS, record: { type: 'object' } } },
      }),
    ];
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['invalid_collection_schema']);
  });

  it('drops the panel when a form field does not fit the record schema', async () => {
    const tree = {
      ...TREE,
      root: {
        ...FORM,
        children: [
          ...FORM.children,
          { type: 'checkbox', name: 'extra', label: 'Not in the schema' },
        ],
      },
    };
    f.runtime.panels = () => [formPanel('job_1', { tree })];
    expect(await slotPanels()).toEqual([]);
    expect(dropReasons()).toEqual(['form_schema_mismatch']);
  });

  it('drops the panel when the form target id is not a valid record id', async () => {
    expect(await slotPanels({ jobId: 'job 1' })).toEqual([]);
    expect(dropReasons()).toEqual(['invalid_record_id']);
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
    const resolved = Object.fromEntries(
      ['a', 'b', 'c', 'd', 'e'].map((key) => [
        key,
        { record: { collection: 'inspections', id: 'job_1' } },
      ]),
    );
    f.runtime.panels = () => [
      {
        feature: FEATURE,
        panelId: PANEL_ID,
        tree: { protocol: 1, data, root: { type: 'text', value: 'x' } },
        data: resolved,
        collections: { inspections: INSPECTIONS },
      },
    ];
    // The fake validates its own answer like the runtime would: it cannot even send this.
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

  it('renders buttons and forms whose actions are allowlisted, without running them', async () => {
    const [panel] = await slotPanels();
    expect(JSON.stringify(panel?.tree)).toContain(BUTTON.id);
    expect(f.runRecord).not.toHaveBeenCalled();
    expect(f.runReview).not.toHaveBeenCalled();
  });
});
