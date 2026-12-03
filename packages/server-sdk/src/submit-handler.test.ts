import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  FEATURE,
  INSPECTIONS,
  PANEL_ID,
  SLOT,
  TENANT_A,
  TENANT_B,
  browserPost,
  formPanel,
  phase2Fixture,
} from './test-phase2.ts';
import type { Phase2Fixture } from './test-phase2.ts';

const KEY = '0123456789abcdef0123456789abcdef';
const KEY_2 = 'fedcba9876543210fedcba9876543210';
const SECRET_NOTE = 'secret-notes-9f2c';

let f: Phase2Fixture;

beforeEach(async () => {
  f = await phase2Fixture();
});

afterEach(async () => {
  await f.close();
});

function formBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slot: SLOT,
    slotContext: { jobId: 'job_1' },
    feature: FEATURE,
    panelId: PANEL_ID,
    formId: 'inspection',
    values: { photos: true, wiring: true },
    expectedVersion: null,
    idempotencyKey: KEY,
    ...overrides,
  };
}

function buttonBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slot: SLOT,
    slotContext: { jobId: 'job_1' },
    feature: FEATURE,
    panelId: PANEL_ID,
    buttonId: 'request-review',
    idempotencyKey: KEY,
    ...overrides,
  };
}

interface Answer {
  readonly status: number;
  readonly contentType: string | null;
  readonly body: Record<string, unknown> & {
    code?: string;
    panel?: {
      data: Record<string, unknown>;
      forms?: Record<string, { expectedVersion: number | null }>;
    } | null;
    current?: { version: number; value: Record<string, unknown> } | null;
  };
}

async function submit(
  body: unknown,
  headers: Record<string, string> = {},
  init: RequestInit = {},
): Promise<Answer> {
  const request = browserPost('/api/adaptive/submit', body, headers);
  const response = await f.server.handleSubmitRequest(
    init.method === undefined
      ? request
      : new Request(request.url, { ...init, headers: request.headers }),
  );
  const text = await response.text();
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    body: text === '' ? {} : JSON.parse(text),
  };
}

/** Keys of stored feature records (not idempotency entries). */
function recordKeys(): string[] {
  return [...f.storage.dump().keys()].filter((key) => key.includes('/inspections/r/'));
}

describe('same-origin protections (shared with the slot route)', () => {
  it.each([
    ['no CSRF header', { 'x-adaptive-request': '' }],
    ['a cross-site fetch', { 'sec-fetch-site': 'cross-site' }],
    ['a foreign origin', { origin: 'https://evil.test' }],
  ])('refuses %s with 403 before any runtime call or write', async (_, headers) => {
    const answer = await submit(formBody(), headers);
    expect(answer.status).toBe(403);
    expect(answer.contentType).toBe('application/problem+json');
    expect(answer.body.code).toBe('forbidden');
    expect(f.runtime.slotCalls).toHaveLength(0);
    expect(f.runRecord).not.toHaveBeenCalled();
    expect(recordKeys()).toEqual([]);
  });

  it('accepts only POST, JSON and bodies up to 16 KiB', async () => {
    expect((await submit(formBody(), {}, { method: 'GET' })).status).toBe(405);
    expect((await submit(formBody(), { 'content-type': 'text/plain' })).status).toBe(415);
    const big = formBody({ values: { notes: 'x'.repeat(17_000) } });
    expect((await submit(big)).status).toBe(413);
  });

  it('answers 401 without a session, for registered and unknown slots alike', async () => {
    f.session = null;
    expect((await submit(formBody())).status).toBe(401);
    expect((await submit(formBody({ slot: 'job.unknown.place' }))).status).toBe(401);
    expect(f.runtime.slotCalls).toHaveLength(0);
  });

  it('fails closed when the runtime answer is not authentic', async () => {
    f.runtime.impostor = true;
    const answer = await submit(formBody());
    expect(answer.status).toBe(503);
    expect(answer.body['diagnosticId']).toMatch(/^[0-9a-f]{32}$/);
    expect(recordKeys()).toEqual([]);
    expect(f.runRecord).not.toHaveBeenCalled();
  });
});

describe('identity and the authoritative tree', () => {
  it('takes tenant and actor from the session only', async () => {
    const forged = await submit(formBody({ tenantId: TENANT_B.tenantId }));
    expect(forged.status).toBe(400);
    const answer = await submit(formBody());
    expect(answer.status).toBe(200);
    expect(f.runtime.slotCalls[0]?.context.tenantId).toBe(TENANT_A.tenantId);
    expect(f.runRecord.mock.calls[0]?.[0].tenantId).toBe(TENANT_A.tenantId);
    expect(f.runRecord.mock.calls[0]?.[0].actor).toEqual(TENANT_A.actor);
    expect(recordKeys()).toEqual([
      'adaptive/v1/app_fieldservice/development/tenant-a/installation-compliance/inspections/r/job_1',
    ]);
  });

  it.each([
    ['a tree in the body', { tree: { protocol: 1, data: {}, root: { type: 'text', value: 'x' } } }],
    ['a collection in the body', { collection: 'other' }],
    ['an action in the body', { action: 'jobs.deleteEverything' }],
    ['a record id in the body', { recordId: 'job_2' }],
  ])('rejects %s (400): the browser only names things', async (_, extra) => {
    expect((await submit(formBody(extra))).status).toBe(400);
    expect(recordKeys()).toEqual([]);
  });

  it.each([
    ['an unknown form', { formId: 'not-there' }],
    ['a button id used as a form', { formId: 'request-review' }],
    ['another feature', { feature: 'other-feature' }],
    ['another panel', { panelId: 'other-panel' }],
  ])('answers 404 for %s', async (_, overrides) => {
    const answer = await submit(formBody(overrides));
    expect(answer.status).toBe(404);
    expect(answer.body.code).toBe('not_found');
    expect(recordKeys()).toEqual([]);
    expect(f.runRecord).not.toHaveBeenCalled();
  });

  it('refuses a panel whose action the slot does not allowlist, whatever the runtime says', async () => {
    await f.close();
    f = await phase2Fixture({ slotActions: ['jobs.requestReview'] });
    const answer = await submit(formBody());
    expect(answer.status).toBe(404);
    expect(recordKeys()).toEqual([]);
    expect(f.authorizeRecord).not.toHaveBeenCalled();
  });

  it('refuses a collection the feature does not declare', async () => {
    f.runtime.panels = () => [formPanel('job_1', { collections: {} })];
    expect((await submit(formBody())).status).toBe(404);
    expect(recordKeys()).toEqual([]);
  });

  it('writes nothing when the panel does not render for this user (a resource refuses)', async () => {
    f.authorizeJob.mockReturnValue(false);
    const form = await submit(formBody());
    expect(form.status).toBe(404);
    const button = await submit(buttonBody());
    expect(button.status).toBe(404);
    expect(recordKeys()).toEqual([]);
    expect(f.authorizeRecord).not.toHaveBeenCalled();
    expect(f.runReview).not.toHaveBeenCalled();
    // The resource saw the trusted actor and the job the form would write.
    expect(f.authorizeJob.mock.calls[0]?.[0]).toMatchObject({
      tenantId: TENANT_A.tenantId,
      input: { jobId: 'job_1' },
    });
  });

  it('writes under the record id the tree derives from the slot context', async () => {
    const answer = await submit(formBody({ slotContext: { jobId: 'job_7' } }));
    expect(answer.status).toBe(200);
    expect(recordKeys()[0]).toMatch(/\/r\/job_7$/);
  });
});

describe('values', () => {
  it.each([
    ['a field outside the form', { photos: true, wiring: true, approved: true }],
    ['a checkbox that is not a boolean', { photos: 'yes', wiring: true }],
    ['a select value outside its options', { photos: true, wiring: true, result: 'maybe' }],
    ['a number above max', { photos: true, wiring: true, count: 101 }],
    ['text over maxLength', { photos: true, wiring: true, notes: 'x'.repeat(201) }],
    ['a missing required field (collection schema)', { photos: true }],
    ['a fractional count (collection schema: integer)', { photos: true, wiring: true, count: 1.5 }],
  ])('rejects %s with 422 and writes nothing', async (_, values) => {
    const answer = await submit(formBody({ values }));
    expect(answer.status).toBe(422);
    expect(answer.body.code).toBe('invalid_values');
    expect(recordKeys()).toEqual([]);
    expect(f.authorizeRecord).not.toHaveBeenCalled();
  });

  it('requires expectedVersion to save a record', async () => {
    const body = formBody();
    delete body['expectedVersion'];
    expect((await submit(body)).status).toBe(400);
  });

  it('enforces the collection maxRecordBytes', async () => {
    f.runtime.panels = () => [
      formPanel('job_1', { collections: { inspections: { ...INSPECTIONS, maxRecordBytes: 40 } } }),
    ];
    const answer = await submit(
      formBody({ values: { photos: true, wiring: true, notes: 'x'.repeat(50) } }),
    );
    expect(answer.status).toBe(422);
  });
});

describe('write, then action', () => {
  it('creates the record, runs the action with mapped input and returns the refreshed panel', async () => {
    const answer = await submit(
      formBody({ values: { photos: true, wiring: false, result: 'pass' } }),
    );
    expect(answer.status).toBe(200);
    expect(answer.body.panel?.data['inspection']).toEqual({
      photos: true,
      wiring: false,
      result: 'pass',
    });
    expect(answer.body.panel?.forms).toEqual({ inspection: { expectedVersion: 1 } });
    expect(f.runRecord).toHaveBeenCalledTimes(1);
    const args = f.runRecord.mock.calls[0]?.[0];
    expect(args?.input).toEqual({ jobId: 'job_1', complete: true, source: 'panel' });
    expect(args?.feature).toBe(FEATURE);
    expect(args?.slot).toBe(SLOT);
    expect(args?.idempotencyKey).toBe(KEY);
    // The record is written before the action runs.
    expect(f.audits.map((event) => [event.outcome, event.scope.panelId])).toEqual([
      ['succeeded', PANEL_ID],
    ]);
  });

  it('updates with compare-and-set on expectedVersion', async () => {
    const version = await f.seed({ photos: false, wiring: false });
    const answer = await submit(formBody({ expectedVersion: version }));
    expect(answer.status).toBe(200);
    expect(answer.body.panel?.forms).toEqual({ inspection: { expectedVersion: version + 1 } });
  });

  it('answers 409 with the current record on a version conflict, and runs nothing', async () => {
    await f.seed({ photos: false, wiring: false });
    const version = await f.seed({ photos: true, wiring: false });
    const answer = await submit(formBody({ expectedVersion: version - 1 }));
    expect(answer.status).toBe(409);
    expect(answer.body.code).toBe('version_conflict');
    expect(answer.body.current).toEqual({ version, value: { photos: true, wiring: false } });
    expect(answer.body.panel?.forms).toEqual({ inspection: { expectedVersion: version } });
    expect(f.runRecord).not.toHaveBeenCalled();
  });

  it('answers 409 when creating a record that exists', async () => {
    await f.seed({ photos: false, wiring: false });
    const answer = await submit(formBody({ expectedVersion: null }));
    expect(answer.status).toBe(409);
    expect(answer.body.current?.version).toBe(1);
  });

  it('writes nothing when the host refuses the action', async () => {
    f.authorizeRecord.mockReturnValue(false);
    const answer = await submit(formBody());
    expect(answer.status).toBe(403);
    expect(answer.contentType).toBe('application/problem+json');
    expect(answer.body.code).toBe('action_denied');
    expect(recordKeys()).toEqual([]);
    expect(f.runRecord).not.toHaveBeenCalled();
    expect(f.audits.map((event) => event.outcome)).toEqual(['denied']);
  });

  it('keeps the write when the action fails after it, and shows it in the refreshed panel', async () => {
    f.runRecord.mockImplementationOnce(() => {
      throw new Error('host db down');
    });
    const failed = await submit(formBody());
    expect(failed.status).toBe(500);
    expect(failed.body.code).toBe('action_failed');
    expect(failed.body.panel?.data['inspection']).toEqual({ photos: true, wiring: true });
    expect(failed.body.panel?.forms).toEqual({ inspection: { expectedVersion: 1 } });
    // The user submits again: a new attempt with the version the panel shows.
    const retried = await submit(formBody({ expectedVersion: 1, idempotencyKey: KEY_2 }));
    expect(retried.status).toBe(200);
    expect(f.runRecord).toHaveBeenCalledTimes(2);
  });

  it('is idempotent for a replayed attempt: one write, one action run, same answer', async () => {
    const first = await submit(formBody());
    const replay = await submit(formBody());
    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.body.panel?.data).toEqual(first.body.panel?.data);
    expect(f.runRecord).toHaveBeenCalledTimes(1);
    expect(f.audits.map((event) => event.outcome)).toEqual(['succeeded', 'replayed']);
    expect(f.storage.dump().get(recordKeys()[0] ?? '')).toMatchObject({ value: { photos: true } });
    expect(first.body.panel?.forms).toEqual({ inspection: { expectedVersion: 1 } });
    expect(replay.body.panel?.forms).toEqual({ inspection: { expectedVersion: 1 } });
  });

  it('keeps tenants independent: the same key in another tenant runs and writes again', async () => {
    await submit(formBody());
    f.session = TENANT_B;
    const answer = await submit(formBody());
    expect(answer.status).toBe(200);
    expect(f.runRecord).toHaveBeenCalledTimes(2);
    expect(recordKeys().map((key) => key.split('/')[4])).toEqual(['tenant-a', 'tenant-b']);
  });

  it('answers 503 and runs no action when the write fails', async () => {
    f.storage.failNext = 'commit';
    const answer = await submit(formBody());
    expect(answer.status).toBe(503);
    expect(f.runRecord).not.toHaveBeenCalled();
  });

  it('audits without raw values', async () => {
    const answer = await submit(
      formBody({ values: { photos: true, wiring: true, notes: SECRET_NOTE } }),
    );
    expect(answer.status).toBe(200);
    expect(f.audits).toHaveLength(1);
    expect(f.audits[0]).toMatchObject({
      action: 'jobs.recordInspection',
      actor: TENANT_A.actor,
      scope: { tenantId: TENANT_A.tenantId, feature: FEATURE, slot: SLOT, panelId: PANEL_ID },
      traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
      inputDigest: expect.stringMatching(/^sha256:/),
    });
    expect(JSON.stringify(f.audits)).not.toContain(SECRET_NOTE);
    expect(f.capture.text()).not.toContain(SECRET_NOTE);
  });
});

describe('buttons', () => {
  it('runs the action with input from the slot and the SDK-resolved data, and writes nothing', async () => {
    const answer = await submit(buttonBody());
    expect(answer.status).toBe(200);
    expect(f.runReview.mock.calls[0]?.[0].input).toEqual({ jobId: 'job_1', status: 'in_progress' });
    expect(answer.body.panel?.data['job']).toEqual({ id: 'job_1', status: 'in_progress' });
    expect(recordKeys()).toEqual([]);
  });

  it('rejects values or expectedVersion for a button', async () => {
    expect((await submit(buttonBody({ values: { photos: true } }))).status).toBe(400);
    expect((await submit(buttonBody({ expectedVersion: 1 }))).status).toBe(400);
    expect(f.runReview).not.toHaveBeenCalled();
  });

  it('refuses an unauthorized button action', async () => {
    f.authorizeReview.mockReturnValue(false);
    const answer = await submit(buttonBody());
    expect(answer.status).toBe(403);
    expect(f.runReview).not.toHaveBeenCalled();
  });

  it('answers 404 for a form id used as a button', async () => {
    expect((await submit(buttonBody({ buttonId: 'inspection' }))).status).toBe(404);
  });
});
