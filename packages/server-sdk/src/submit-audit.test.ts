/**
 * Audit of the submit route (WP-P2R finding 8): every record write and every refusal after the
 * user was identified reaches `onSubmitAudit` as a protocol `submit-audit-event`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FEATURE, PANEL_ID, SLOT, TENANT_A, browserPost, phase2Fixture } from './test-phase2.ts';
import type { Phase2Fixture } from './test-phase2.ts';

const KEY = '0123456789abcdef0123456789abcdef';
const KEY_2 = 'fedcba9876543210fedcba9876543210';
const SECRET = 'secret-notes-0a1b';

let f: Phase2Fixture;

beforeEach(async () => {
  f = await phase2Fixture();
});

afterEach(async () => {
  await f.close();
});

async function submit(overrides: Record<string, unknown> = {}): Promise<number> {
  const response = await f.server.handleSubmitRequest(
    browserPost('/api/eachform/submit', {
      slot: SLOT,
      slotContext: { jobId: 'job_1' },
      feature: FEATURE,
      panelId: PANEL_ID,
      formId: 'inspection',
      values: { photos: true, wiring: true, notes: SECRET },
      expectedVersion: null,
      idempotencyKey: KEY,
      ...overrides,
    }),
  );
  await response.text();
  return response.status;
}

const WHO = {
  appId: 'app_fieldservice',
  environment: 'development',
  tenantId: TENANT_A.tenantId,
  actorId: TENANT_A.actor.id,
  slot: SLOT,
};
const WHERE = {
  feature: FEATURE,
  panelId: PANEL_ID,
  trigger: { kind: 'form', id: 'inspection' },
};

describe('submit audit events', () => {
  it('reports a record write with its version, and a transport retry as replayed', async () => {
    expect(await submit()).toBe(200);
    expect(await submit()).toBe(200);
    expect(f.submitAudits).toEqual([
      {
        ...WHO,
        ...WHERE,
        record: { collection: 'inspections', id: 'job_1', version: 1 },
        idempotencyKey: KEY,
        outcome: 'written',
        traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
        at: expect.stringMatching(/Z$/),
      },
      expect.objectContaining({
        outcome: 'replayed',
        record: expect.objectContaining({ version: 1 }),
      }),
    ]);
    // The action is audited on its own sink, as before.
    expect(f.audits.map((event) => event.outcome)).toEqual(['succeeded', 'replayed']);
    expect(JSON.stringify(f.submitAudits)).not.toContain(SECRET);
  });

  it('logs record writes with the tenant and actor', async () => {
    expect(await submit()).toBe(200);
    const written = f.capture.events.find(
      (event) => event.event === 'eachform.submit.record_written',
    );
    expect(written?.fields).toMatchObject({
      tenantId: TENANT_A.tenantId,
      actorId: TENANT_A.actor.id,
      collection: 'inspections',
      version: 1,
    });
  });

  it.each([
    [
      'the panel does not render for the user',
      () => {
        f.authorizeJob.mockReturnValue(false);
      },
      {},
      404,
      'not_found',
    ],
    [
      'records.authorize refuses the write',
      () => {
        f.authorizeRecords.mockImplementation(({ access }) => access === 'read');
      },
      {},
      403,
      'forbidden',
    ],
    [
      'invalid values',
      () => undefined,
      { values: { photos: 'yes', wiring: true } },
      422,
      'invalid_values',
    ],
    ['a stale version', () => undefined, { expectedVersion: 7 }, 409, 'version_conflict'],
  ])('reports a refusal: %s', async (_, arrange, overrides, status, code) => {
    arrange();
    expect(await submit(overrides)).toBe(status);
    expect(f.submitAudits).toHaveLength(1);
    expect(f.submitAudits[0]).toMatchObject({ ...WHO, ...WHERE, outcome: 'refused', code });
    expect(JSON.stringify(f.submitAudits)).not.toContain(SECRET);
  });

  it('reports a refusal before the panel is found without naming one', async () => {
    expect(await submit({ panelId: 'other-panel' })).toBe(404);
    expect(f.submitAudits).toEqual([
      expect.objectContaining({ ...WHO, outcome: 'refused', code: 'not_found' }),
    ]);
    expect(f.submitAudits[0]).not.toHaveProperty('feature');
  });

  it('reports nothing without a session or for an unknown slot', async () => {
    f.session = null;
    expect(await submit()).toBe(401);
    f.session = TENANT_A;
    expect(await submit({ slot: 'job.unknown', idempotencyKey: KEY_2 })).toBe(404);
    expect(f.submitAudits).toEqual([]);
  });

  it('a throwing sink is logged and changes nothing', async () => {
    await f.close();
    f = await phase2Fixture({
      server: {
        onSubmitAudit: () => {
          throw new Error('audit log down');
        },
      },
    });
    expect(await submit()).toBe(200);
    expect(f.capture.events.map((event) => event.event)).toContain('eachform.submit.audit_failed');
  });
});
