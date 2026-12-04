/**
 * Host authorization of feature records (WP-P2R findings 2 and 6, ADR-0012): a slot's
 * `records.authorize` runs for every record read and write, record panels are dropped in slots
 * without it, and the optional `records.collections` allowlist bounds what a runtime answer may
 * point a slot at.
 */
import type { FormNode, UiTree } from '@eachform/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { EachformConfigError } from './errors.ts';
import { createEachformServer } from './server.ts';
import { deadlines, deferred, untilPending } from './test-clock.ts';
import {
  FEATURE,
  FORM,
  INSTALLED,
  PANEL_ID,
  SLOT,
  TENANT_A,
  browserPost,
  phase2Fixture,
} from './test-phase2.ts';
import type { FixtureOptions, Phase2Fixture } from './test-phase2.ts';

const KEY = '0123456789abcdef0123456789abcdef';

let f: Phase2Fixture | undefined;

async function fixture(options: FixtureOptions = {}): Promise<Phase2Fixture> {
  f = await phase2Fixture(options);
  return f;
}

afterEach(async () => {
  await f?.close();
  f = undefined;
});

async function slotPanels(fx: Phase2Fixture, jobId = 'job_1'): Promise<{ data: unknown }[]> {
  const response = await fx.server.handleSlotRequest(
    browserPost('/api/eachform/slots', { slot: SLOT, slotContext: { jobId } }),
  );
  expect(response.status).toBe(200);
  const body: { panels: { data: unknown }[] } = JSON.parse(await response.text());
  return body.panels;
}

async function save(
  fx: Phase2Fixture,
  overrides: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fx.server.handleSubmitRequest(
    browserPost('/api/eachform/submit', {
      slot: SLOT,
      slotContext: { jobId: 'job_1' },
      feature: FEATURE,
      panelId: PANEL_ID,
      formId: 'inspection',
      values: { photos: true, wiring: true },
      expectedVersion: null,
      idempotencyKey: KEY,
      ...overrides,
    }),
  );
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : JSON.parse(text) };
}

function recordKeys(fx: Phase2Fixture): string[] {
  return fx.storage.inner.keys().filter((key) => key.includes('/r/'));
}

function dropReasons(fx: Phase2Fixture): unknown[] {
  return fx.capture.events
    .filter((event) => event.event === 'eachform.slot.panel_dropped')
    .map((event) => event.fields['reason']);
}

describe('records are denied by default', () => {
  it('drops record panels in a slot without records.authorize, and refuses their submits', async () => {
    const fx = await fixture({ slotRecords: null });
    await fx.seed({ photos: true, wiring: true });
    expect(await slotPanels(fx)).toEqual([]);
    expect(dropReasons(fx)).toEqual(['records_not_allowed_in_slot']);
    const answer = await save(fx, { expectedVersion: 1 });
    expect(answer.status).toBe(404);
    expect(fx.runRecord).not.toHaveBeenCalled();
    expect(fx.resolveJob).not.toHaveBeenCalled();
  });

  it('still renders panels without records in such a slot', async () => {
    const fx = await fixture({ slotRecords: null });
    const tree: UiTree = {
      protocol: 1,
      data: { job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } },
      root: { type: 'text', value: { bind: 'data.job.status' } },
    };
    fx.runtime.panels = () => [{ ...INSTALLED, tree }];
    expect(await slotPanels(fx)).toHaveLength(1);
  });

  it('drops a panel whose form saves a record even without a record source of its own kind', async () => {
    // A form's saveRecord is always one of the panel's record sources (protocol), so the check
    // on sources covers it; the slot without `records` drops the whole panel.
    const fx = await fixture({ slotRecords: null });
    const tree: UiTree = {
      protocol: 1,
      data: { inspection: { record: { collection: 'inspections', id: { bind: 'slot.jobId' } } } },
      root: { type: 'stack', children: [FORM satisfies FormNode] },
    };
    fx.runtime.panels = () => [{ ...INSTALLED, tree }];
    expect(await slotPanels(fx)).toEqual([]);
  });
});

describe('records.authorize', () => {
  it('runs for every read and write, with the trusted context and the resolved record', async () => {
    const fx = await fixture();
    expect((await save(fx)).status).toBe(200);
    const calls = fx.authorizeRecords.mock.calls.map(([args]) => args);
    // The render gate reads, the write, then the refreshed panel reads again.
    expect(calls.map((args) => args.access)).toEqual(['read', 'write', 'read']);
    for (const args of calls) {
      expect(args).toMatchObject({
        tenantId: TENANT_A.tenantId,
        actor: TENANT_A.actor,
        context: TENANT_A,
        feature: FEATURE,
        collection: 'inspections',
        id: 'job_1',
        slot: SLOT,
        traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
      });
      expect(args.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it.each([
    ['false', false],
    ['a truthy string', 'true'],
    ['1', 1],
    ['an object', { allowed: true }],
    ['undefined', undefined],
  ])('allows only exactly true: %s drops the panel before the store is read', async (_, value) => {
    const fx = await fixture();
    await fx.seed({ photos: true, wiring: true, notes: 'private' });
    fx.authorizeRecords.mockReturnValue(value);
    const panels = await slotPanels(fx);
    expect(panels).toEqual([]);
    expect(JSON.stringify(panels)).not.toContain('private');
    expect(dropReasons(fx)).toEqual(['record_unauthorized']);
  });

  it('accepts a promise of true', async () => {
    const fx = await fixture();
    fx.authorizeRecords.mockResolvedValue(true);
    expect(await slotPanels(fx)).toHaveLength(1);
  });

  it('a hook that throws or misses the deadline drops the panel', async () => {
    const fx = await fixture({
      server: { slotRoute: { allowedOrigins: ['http://app.test'], resourceTimeoutMs: 50 } },
    });
    fx.authorizeRecords.mockImplementation(() => {
      throw new Error('directory down');
    });
    expect(await slotPanels(fx)).toEqual([]);
    // Held until after the 50 ms resource deadline has passed on the manual clock.
    const reached = deferred();
    const answer = deferred<boolean>();
    fx.authorizeRecords.mockImplementation(() => {
      reached.resolve();
      return answer.promise;
    });
    const panels = slotPanels(fx);
    await reached.promise;
    // Let the panel's other loads (its resource) finish first: only the hook's timer expires.
    await untilPending(1);
    deadlines().advance(50);
    expect(await panels).toEqual([]);
    answer.resolve(true);
    expect(dropReasons(fx)).toEqual(['record_authorize_failed', 'record_authorize_timeout']);
  });

  it('a refused write is 403: nothing is written and the action never runs', async () => {
    const fx = await fixture();
    fx.authorizeRecords.mockImplementation(({ access }) => access === 'read');
    const answer = await save(fx);
    expect(answer.status).toBe(403);
    expect(answer.body['code']).toBe('forbidden');
    expect(recordKeys(fx)).toEqual([]);
    expect(fx.authorizeRecord).not.toHaveBeenCalled();
    expect(fx.runRecord).not.toHaveBeenCalled();
  });

  it('a write hook that throws is 503, with nothing written', async () => {
    const fx = await fixture();
    fx.authorizeRecords.mockImplementation(({ access }) => {
      if (access === 'write') throw new Error('directory down');
      return true;
    });
    const answer = await save(fx);
    expect(answer.status).toBe(503);
    expect(recordKeys(fx)).toEqual([]);
    expect(fx.runRecord).not.toHaveBeenCalled();
  });

  it('a button-only panel never asks it', async () => {
    const fx = await fixture();
    const tree: UiTree = {
      protocol: 1,
      data: { job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } },
      root: {
        type: 'button',
        id: 'request-review',
        label: 'Request review',
        action: 'jobs.requestReview',
        input: { jobId: { bind: 'slot.jobId' }, status: { bind: 'data.job.status' } },
      },
    };
    fx.runtime.panels = () => [{ ...INSTALLED, tree }];
    expect(await slotPanels(fx)).toHaveLength(1);
    expect(fx.authorizeRecords).not.toHaveBeenCalled();
  });
});

describe('records.collections (host allowlist)', () => {
  it('drops a panel using a (feature, collection) the slot does not list, whatever the runtime says', async () => {
    const fx = await fixture({ recordCollections: { 'other-feature': ['inspections'] } });
    expect(await slotPanels(fx)).toEqual([]);
    expect(dropReasons(fx)).toEqual(['collection_not_allowed_in_slot']);
    expect(fx.authorizeRecords).not.toHaveBeenCalled();
    expect((await save(fx)).status).toBe(404);
  });

  it('without an allowlist, authorize sees every feature the runtime resolves', async () => {
    const fx = await fixture({ recordCollections: null });
    fx.runtime.panels = () => [{ ...INSTALLED, feature: 'payroll-notes' }];
    fx.authorizeRecords.mockImplementation(({ feature }) => feature === FEATURE);
    expect(await slotPanels(fx)).toEqual([]);
    expect(fx.authorizeRecords.mock.calls[0]?.[0]).toMatchObject({ feature: 'payroll-notes' });
  });

  it('drops a panel whose record sources use a collection the resolution does not grant', async () => {
    // The protocol already refuses such a resolution; the SDK checks the grant itself too.
    const fx = await fixture();
    fx.runtime.panels = () => [{ ...INSTALLED, grantedCollections: [] }];
    expect(await slotPanels(fx)).toEqual([]);
  });
});

function server() {
  return createEachformServer({ appId: 'app_x', environment: 'test' });
}

const base = {
  version: '1.0.0',
  description: 'Sidebar.',
  context: z.strictObject({ jobId: z.string() }),
};

const yes = (): boolean => true;

describe('slot registration', () => {
  it.each([
    ['not an object', 'yes'],
    ['without authorize', {}],
    ['authorize not a function', { authorize: true }],
    ['an unknown option', { authorize: yes, read: true }],
    ['collections not a map', { authorize: yes, collections: ['inspections'] }],
    ['a bad feature id', { authorize: yes, collections: { Bad_Feature: ['x'] } }],
    ['a bad collection name', { authorize: yes, collections: { feature: ['Bad-Name'] } }],
    ['a collection twice', { authorize: yes, collections: { feature: ['a', 'a'] } }],
  ])('refuses records %s', (_, records) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately invalid
    expect(() => server().slot('job.sidebar', { ...base, records } as never)).toThrow(
      EachformConfigError,
    );
  });

  it('accepts authorize with or without an allowlist, and keeps records out of the contract', () => {
    const eachform = server();
    eachform.slot('job.sidebar', { ...base, records: { authorize: (): boolean => true } });
    eachform.slot('job.header', {
      ...base,
      records: {
        authorize: async (): Promise<boolean> => true,
        collections: { 'my-feature': ['notes'] },
      },
    });
    const { bundle } = eachform.exportContract();
    expect(Object.keys(bundle.slots).toSorted()).toEqual(['job.header', 'job.sidebar']);
    expect(JSON.stringify(bundle)).not.toContain('my-feature');
    expect(JSON.stringify(bundle)).not.toContain('records');
  });
});
