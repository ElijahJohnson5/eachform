/**
 * WP-P2R security review of Phase 2: host SDK side (docs/phase2/security-review.md).
 *
 * `WP-P2R finding N: …` tests are skipped: each asserts the property the review expected and
 * fails on the reviewed revision (run it with `it.only` / without `.skip` to see the
 * vulnerability). The other tests pin properties that held under attack and stay enabled.
 */
import type { CollectionDefinition, FeatureStorage, FormNode, UiTree } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ActionError } from './errors.ts';
import { featureStorage } from './server.ts';
import type { StorageAdapter } from './storage/adapter.ts';
import { StorageError } from './storage/errors.ts';
import { StorageService } from './storage/feature-store.ts';
import { KeyError, collectionKeys, encodeIndexValue, tenantPrefix } from './storage/keys.ts';
import { memoryStore } from './storage/memory.ts';
import { wallBound } from './test-clock.ts';
import {
  APP_ID,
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
  browserPost,
  phase2Fixture,
} from './test-phase2.ts';
import type { Phase2Fixture } from './test-phase2.ts';
import { captureLogger } from './testing.ts';

const KEY = '0123456789abcdef0123456789abcdef';
const KEY_2 = 'fedcba9876543210fedcba9876543210';
const SECRET = 'secret-inspection-notes-51e0';
/** Another actor of tenant A (same tenant, different user). */
const COLLEAGUE = { tenantId: TENANT_A.tenantId, actor: { id: 'user-2', roles: ['technician'] } };

let f: Phase2Fixture;

beforeEach(async () => {
  f = await phase2Fixture();
});

afterEach(async () => {
  vi.useRealTimers();
  await f.close();
});

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function submit(body: Record<string, unknown>): Promise<Answer> {
  const response = await f.server.handleSubmitRequest(
    browserPost('/api/eachform/submit', {
      slot: SLOT,
      slotContext: { jobId: 'job_1' },
      feature: FEATURE,
      panelId: PANEL_ID,
      idempotencyKey: KEY,
      ...body,
    }),
  );
  const text = await response.text();
  const parsed: unknown = text === '' ? {} : JSON.parse(text);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test reads only
  return { status: response.status, body: parsed as Record<string, unknown> };
}

async function slotData(jobId: string): Promise<unknown[]> {
  const response = await f.server.handleSlotRequest(
    browserPost('/api/eachform/slots', { slot: SLOT, slotContext: { jobId } }),
  );
  expect(response.status).toBe(200);
  const body: { panels: { data: unknown }[] } = JSON.parse(await response.text());
  return body.panels.map((panel) => panel.data);
}

function recordKeys(): string[] {
  return f.storage.inner.keys().filter((key) => key.includes('/r/'));
}

/**
 * Idempotency entries. (The review counted every `/_sys/` key; since H6 each tenant also has one
 * fixed counter of its live entries, `/_sys/action-count/n`, for the quota of finding 4.)
 */
function systemKeys(): string[] {
  return f.storage.inner.keys().filter((key) => key.includes('/_sys/actions/'));
}

/** The fixture form without `thenAction`: a pure record write. */
const SAVE_ONLY_FORM: FormNode = {
  ...FORM,
  submit: { saveRecord: { collection: 'inspections', id: { bind: 'slot.jobId' } } },
};

/** A valid feature panel that reads and saves a record keyed by the slot context, no resource. */
const RECORD_ONLY_TREE: UiTree = {
  protocol: 1,
  data: { inspection: { record: { collection: 'inspections', id: { bind: 'slot.jobId' } } } },
  root: { type: 'stack', children: [SAVE_ONLY_FORM] },
};

function withNotes(notes: Record<string, unknown>): FeatureStorage {
  const definition: CollectionDefinition = {
    ...INSPECTIONS,
    record: {
      ...INSPECTIONS.record,
      properties: { ...INSPECTIONS.record.properties, notes: { type: 'string', ...notes } },
    },
  };
  return { protocol: 1, collections: { inspections: definition } };
}

// --- Findings -------------------------------------------------------------------------------------

describe('WP-P2R finding 1: feature-supplied `pattern` runs on the host event loop', () => {
  // A feature's storage declaration could carry any ECMAScript `pattern` (protocol: "compiled
  // only by the host SDK"); Ajv compiled it with the backtracking `RegExp`. The submit route
  // validated the record body before the render gate, so any signed-in user of a tenant that
  // has the feature installed blocked the host process, even for a job they may not see.
  // Fixed (H6): the record schema subset has no regular-expression keyword, so a declaration
  // with one is not a protocol document (the runtime refuses the bundle at load, the SDK the
  // resolution and the declaration), and values are checked only after the render gate.
  it('WP-P2R finding 1: a submitted value cannot block the event loop through a record schema pattern', async () => {
    f.runtime.panels = () => [{ ...INSTALLED, storage: withNotes({ pattern: '^(a+)+$' }) }];
    // The host would refuse this user the job (the panel does not render for them).
    f.authorizeJob.mockReturnValue(false);
    let lag = 0;
    const scheduled = performance.now();
    const timer = new Promise<void>((resolve) => {
      setTimeout(() => {
        lag = performance.now() - scheduled;
        resolve();
      }, 0);
    });
    const started = performance.now();
    // 27 characters take ~0.5 s on a laptop; each extra character roughly doubles it, and the
    // form allows 200 (the protocol up to 500): effectively forever.
    const answer = await submit({
      formId: 'inspection',
      // 30: ~4-30 s on the reviewed revision, so the bounds below hold a clear margin.
      values: { photos: true, wiring: true, notes: `${'a'.repeat(30)}!` },
      expectedVersion: null,
    });
    const elapsed = performance.now() - started;
    await timer;
    // Measured on the reviewed revision: ~0.5-4 s for both, then 422 (values are validated
    // before the render gate, so the user also learns the form exists for this job).
    // The review bounded both by 100 ms; the request includes a signed HTTP round trip to the
    // fake runtime, which exceeded that under `mise run check`'s parallel load (184 ms once). The
    // 503 below shows the pattern was never compiled; the 1 s bounds (far below what a pattern
    // costs) are latency evidence, enforced in the strict timing suite.
    expect(lag).toBeLessThan(wallBound(1000));
    expect(elapsed).toBeLessThan(wallBound(1000));
    // The review expected 404. A declaration with `pattern` is no longer a protocol document,
    // so no authentic resolution can carry it: the SDK refuses the runtime's answer and fails
    // closed (503 `unavailable`), and never answers 422 (nothing was validated).
    expect(answer.status).toBe(503);
    expect(answer.body['code']).toBe('unavailable');
  });

  it('a declaration with a regular-expression keyword never reaches Ajv, even from host code', async () => {
    const service = featureStorage(f.server);
    if (!service) throw new Error('no storage');
    const store = service
      .featureStore(TENANT_A, { id: FEATURE, storage: withNotes({ pattern: '^(a+)+$' }) })
      .collection('inspections');
    const started = performance.now();
    const error = await store
      .validate({ photos: true, wiring: true, notes: `${'a'.repeat(40)}!` })
      .catch((caught: unknown) => caught);
    // Refused as a declaration (nothing compiled); the 100 ms bound is the strict suite's.
    expect(error instanceof StorageError ? error.code : error).toBe('invalid_declaration');
    expect(performance.now() - started).toBeLessThan(wallBound(100));
  });
});

describe('WP-P2R finding 7: values are validated only after the render gate', () => {
  it.each([
    ['values for a field the form lacks', { photos: true, wiring: true, extra: 1 }, null],
    [
      'a value the record schema refuses',
      { photos: true, wiring: true, notes: 'x'.repeat(300) },
      null,
    ],
    ['an expectedVersion the form cannot take', { photos: true, wiring: true }, undefined],
  ])('a user who may not see the panel gets 404 for %s', async (_, values, expectedVersion) => {
    f.authorizeJob.mockReturnValue(false);
    const answer = await submit({
      formId: 'inspection',
      values,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    });
    expect(answer.status).toBe(404);
    expect(answer.body['code']).toBe('not_found');
    expect(answer.body).not.toHaveProperty('errors');
    expect(recordKeys()).toEqual([]);
  });

  it('the same submit from a user who may see the panel is a 400 or 422', async () => {
    const answer = await submit({
      formId: 'inspection',
      values: { photos: true, wiring: true, notes: 'x'.repeat(300) },
      expectedVersion: null,
    });
    expect(answer.status).toBe(422);
  });
});

describe('WP-P2R finding 2: record sources and saves have no per-actor authorization', () => {
  beforeEach(() => {
    f.runtime.panels = () => [{ ...INSTALLED, tree: RECORD_ONLY_TREE }];
  });

  it('WP-P2R finding 2: an actor cannot read or overwrite the record of a job the host never let them see', async () => {
    // A colleague's record for a job this user is not assigned to.
    await f.seed({ photos: true, wiring: true, notes: SECRET }, {}, 'job_secret');
    f.session = COLLEAGUE;
    // The host's per-actor rule refuses. On the reviewed revision it was never asked (nothing in
    // the panel called it); now the slot's `records.authorize` (the fixture's: the job rule)
    // runs for every read and write (H6, ADR-0012).
    f.authorizeJob.mockReturnValue(false);

    const read = await slotData('job_secret');
    expect(JSON.stringify(read)).not.toContain(SECRET);

    const answer = await submit({
      slotContext: { jobId: 'job_secret' },
      formId: 'inspection',
      values: { photos: false, wiring: false, notes: 'overwritten' },
      expectedVersion: 1,
    });
    expect(answer.status).toBe(404);
    expect(f.authorizeRecords.mock.calls.map(([args]) => [args.id, args.access])).toEqual([
      ['job_secret', 'read'],
      ['job_secret', 'read'],
    ]);
    expect(await f.storage.dump()).toSatisfy((dump: Map<string, unknown>) =>
      JSON.stringify([...dump]).includes(SECRET),
    );
  });

  it('bounds finding 2: the write stays inside the trusted tenant and the panel feature', async () => {
    f.session = COLLEAGUE;
    const answer = await submit({
      slotContext: { jobId: 'job_9' },
      formId: 'inspection',
      values: { photos: true, wiring: true },
      expectedVersion: null,
    });
    expect(answer.status).toBe(200);
    expect(recordKeys()).toEqual([
      `adaptive/v1/${APP_ID}/${ENVIRONMENT}/tenant-a/${FEATURE}/inspections/r/job_9`,
    ]);
    // Tenant B sees nothing of it, under the same slot context.
    f.session = TENANT_B;
    expect(JSON.stringify(await slotData('job_9'))).not.toContain('updatedBy');
  });
});

describe('WP-P2R finding 3: a result that was not stored lets the same key run again', () => {
  it('WP-P2R finding 3: one idempotency key never runs the action twice', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    // The storage blip hits the commit that stores the result (after `run` committed its
    // effect in the host's tables).
    f.runRecord.mockImplementation(({ input }) => {
      f.storage.failNext = 'commit';
      return { recorded: input.complete };
    });
    const press = {
      formId: 'inspection',
      values: { photos: true, wiring: true },
      expectedVersion: null,
    };
    expect((await submit(press)).status).toBe(200);
    expect(f.runRecord).toHaveBeenCalledTimes(1);
    // The review also expected `eachform.action.result_not_stored` here: since H6 the SDK
    // retries storing the result, so a one-commit blip loses nothing and is not logged (the
    // outage case below is).
    // The pending lease (timeoutMs 500 + 60 s) runs out; the client (or anyone replaying the
    // captured body) retries the same attempt with the same key.
    vi.setSystemTime(new Date('2026-12-03T10:01:01Z'));
    expect((await submit(press)).status).toBe(200);
    expect(f.runRecord).toHaveBeenCalledTimes(1);
  });

  it('an outage that outlasts the retries leaves the key unknown, never absent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    f.runRecord.mockImplementation(({ input }) => {
      f.storage.failCommits = true;
      return { recorded: input.complete };
    });
    const press = {
      formId: 'inspection',
      values: { photos: true, wiring: true },
      expectedVersion: null,
    };
    expect((await submit(press)).status).toBe(200);
    f.storage.failCommits = false;
    expect(
      f.capture.events.some((event) => event.event === 'eachform.action.result_not_stored'),
    ).toBe(true);
    // After the lease the same attempt gets a distinct, audited answer: never a second run.
    vi.setSystemTime(new Date('2026-12-03T10:01:01Z'));
    const retry = await submit(press);
    expect(retry.status).toBe(409);
    expect(retry.body['code']).toBe('action_outcome_unknown');
    expect(f.runRecord).toHaveBeenCalledTimes(1);
    expect(f.audits.map((event) => event.code ?? event.outcome)).toEqual([
      'succeeded',
      'action_outcome_unknown',
    ]);
  });
});

describe('WP-P2R finding 4: idempotency entries are never removed', () => {
  it('WP-P2R finding 4: expired idempotency entries do not accumulate without bound', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-03T10:00:00Z'));
    for (let index = 0; index < 20; index += 1) {
      const key = index.toString(16).padStart(32, '0');
      // oxlint-disable-next-line no-await-in-loop -- sequential presses
      const answer = await submit({ buttonId: 'request-review', idempotencyKey: key });
      expect(answer.status).toBe(200);
    }
    expect(systemKeys()).toHaveLength(20);
    // Two days later every entry has expired (24 h); a new press stores one more.
    vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
    expect((await submit({ buttonId: 'request-review', idempotencyKey: KEY_2 })).status).toBe(200);
    expect(systemKeys().length).toBeLessThanOrEqual(1);
  });
});

describe('WP-P2R finding 5: a concurrent attempt with another key counts as a transport retry', () => {
  it('WP-P2R finding 5: a second attempt (new key) on a stale version is a conflict, not a replay', async () => {
    const save = {
      formId: 'inspection',
      values: { photos: true, wiring: true },
      expectedVersion: null,
    };
    // Two tabs (or a double submit that bypasses the client's in-flight guard): the same
    // values against the same version, each attempt with its own key.
    expect((await submit({ ...save, idempotencyKey: KEY })).status).toBe(200);
    const second = await submit({ ...save, idempotencyKey: KEY_2 });
    expect(second.status).toBe(409);
    expect(f.runRecord).toHaveBeenCalledTimes(1);
  });

  it('a transport retry of the same attempt (same key) is still done, not a conflict', async () => {
    const save = {
      formId: 'inspection',
      values: { photos: true, wiring: true },
      expectedVersion: null,
    };
    expect((await submit(save)).status).toBe(200);
    const retry = await submit(save);
    expect(retry.status).toBe(200);
    expect(f.runRecord).toHaveBeenCalledTimes(1);
    // The attempt tag stays on the server: never in a panel or a conflict answer.
    const conflict = await submit({ ...save, idempotencyKey: KEY_2 });
    expect(JSON.stringify([retry.body, conflict.body])).not.toContain('attempt');
    const stored = JSON.stringify(
      [...(await f.storage.dump())].filter(([key]) => key.includes('/r/')),
    );
    expect(stored).toContain('"attempt"');
    expect(stored).not.toContain(KEY);
  });
});

describe('WP-P2R finding 6: runtime-supplied collection declarations are trusted and persisted', () => {
  // Fixed (H6): the schema registry is per tenant and records a version only when a record is
  // written under it; slots may allowlist (feature, collection) pairs (`records.collections`).
  it('WP-P2R finding 6: one forged resolution cannot lock a feature out of every later schema version', async () => {
    // A forged or compromised runtime answer (cf. WP-P1R finding 2) carries the feature's
    // collection at the largest version, additive so the registry accepts it.
    const poisoned: CollectionDefinition = {
      ...INSPECTIONS,
      version: Number.MAX_SAFE_INTEGER,
      record: {
        ...INSPECTIONS.record,
        properties: { ...INSPECTIONS.record.properties, x: { type: 'boolean' } },
      },
    };
    f.runtime.panels = () => [
      { ...INSTALLED, storage: { protocol: 1, collections: { inspections: poisoned } } },
    ];
    expect(await slotData('job_1')).toHaveLength(1);

    // The genuine runtime is back and ships the feature's real version 2 (additive): every
    // tenant's panel is dropped as `incompatible_schema`, for as long as the registry entry
    // (in the host's storage, environment wide) exists.
    const v2: CollectionDefinition = {
      ...INSPECTIONS,
      version: 2,
      record: {
        ...INSPECTIONS.record,
        properties: { ...INSPECTIONS.record.properties, y: { type: 'boolean' } },
      },
    };
    f.runtime.panels = () => [
      { ...INSTALLED, storage: { protocol: 1, collections: { inspections: v2 } } },
    ];
    f.session = TENANT_B;
    expect(await slotData('job_1')).toHaveLength(1);
  });

  it('WP-P2R finding 6: a resolution cannot reach another feature’s records', async () => {
    await f.seed({ photos: true, wiring: true, notes: SECRET }, { feature: 'payroll-notes' });
    // A feature the tenant never installed, as a forged resolution names it.
    f.runtime.panels = () => [{ ...INSTALLED, feature: 'payroll-notes' }];
    expect(JSON.stringify(await slotData('job_1'))).not.toContain(SECRET);
  });
});

// --- Properties that held -------------------------------------------------------------------------

describe('held: storage keys keep tenants, features and collections apart', () => {
  const scope = { appId: APP_ID, environment: ENVIRONMENT };

  it('no tenant prefix is a prefix of another tenant’s, whatever the separators', () => {
    const tenants: string[] = [
      'a',
      'a/b',
      'a.b',
      'a..',
      'a/',
      'A',
      'a:b',
      'a|b',
      'a+b',
      'a=b',
      'a@b',
      'a-b',
      'a_b',
    ];
    // `%` is not a tenant character, so an escaped separator cannot be spelled by another tenant.
    expect(() => tenantPrefix(scope, 'a%2Fb')).toThrow(KeyError);
    // A deterministic sample of the whole tenant alphabet, on top of the hand-picked cases.
    const alphabet = 'Aa0._:@|/+=-';
    for (let index = 0; index < 2000; index += 1) {
      let tenant = 'a';
      for (let n = 0; n < 1 + (index % 6); n += 1) {
        tenant += alphabet[(index * 7 + n * 13) % alphabet.length] ?? '';
      }
      tenants.push(tenant);
    }
    const prefixes = new Map(tenants.map((tenant) => [tenantPrefix(scope, tenant), tenant]));
    // Escaping is injective: distinct tenants, distinct prefixes.
    expect(prefixes.size).toBe(new Set(tenants).size);
    const overlapping: string[] = [];
    for (const [a, tenantA] of prefixes) {
      for (const [b, tenantB] of prefixes) {
        if (tenantA !== tenantB && b.startsWith(a)) overlapping.push(`${tenantA} ⊂ ${tenantB}`);
      }
    }
    expect(overlapping).toEqual([]);
  });

  it('collection keys of different features or collections never share a record prefix', () => {
    const a = collectionKeys(scope, 'tenant-a', 'notes', 'items');
    const b = collectionKeys(scope, 'tenant-a', 'notes-items', 'x');
    const c = collectionKeys(scope, 'tenant-a', 'notes', 'itemsA');
    for (const [x, y] of [
      [a, b],
      [a, c],
      [b, a],
      [c, a],
    ] as const) {
      expect(y.records.startsWith(x.records)).toBe(false);
      expect(y.record('r1').startsWith(x.records)).toBe(false);
    }
  });

  it('index values are tagged by type and never normalised (NFC ≠ NFD, case kept)', () => {
    const values = [
      '1',
      1,
      true,
      'true',
      '\u00e9',
      String.fromCodePoint(0x65, 0x301),
      'A',
      'a',
      'x'.repeat(200),
    ];
    const encoded = values.map((value) => encodeIndexValue(value));
    expect(new Set(encoded).size).toBe(values.length);
    for (const value of encoded) expect(value).toMatch(/^[a-z]\.[A-Za-z0-9_.%-]+$/);
  });

  it('an adapter that returns keys outside the scan (e.g. a non-C collation) fails closed', async () => {
    const inner = memoryStore();
    const capture = captureLogger();
    const service = new StorageService({ adapter: inner, scope, logger: capture.logger });
    const target = { id: FEATURE, storage: STORAGE };
    const victim = service
      .featureStore({ tenantId: 'tenant-b', actor: { id: 'u', roles: [] } }, target)
      .collection('inspections');
    await victim.create('job_1', { photos: true, wiring: true, notes: SECRET });
    // A scan that ignores the prefix (what a linguistic collation can do to a range scan).
    const sloppy: StorageAdapter = {
      get: (key) => inner.get(key),
      commit: (ops) => inner.commit(ops),
      scan: (_prefix, options) => inner.scan('adaptive/', options),
    };
    const leaky = new StorageService({ adapter: sloppy, scope, logger: capture.logger });
    const attacker = leaky
      .featureStore({ tenantId: 'tenant-a', actor: { id: 'u', roles: [] } }, target)
      .collection('inspections');
    const error = await attacker.list().catch((caught: unknown) => caught);
    expect(error instanceof StorageError ? error.code : error).toBe('corrupt_record');
    expect(JSON.stringify(error)).not.toContain(SECRET);
  });

  it('concurrent creates never exceed maxRecordsPerTenant, and the cap is per tenant', async () => {
    const service = new StorageService({
      adapter: memoryStore(),
      scope,
      logger: captureLogger().logger,
    });
    const capped: FeatureStorage = {
      protocol: 1,
      collections: { inspections: { ...INSPECTIONS, maxRecordsPerTenant: 5 } },
    };
    const store = (tenantId: string) =>
      service
        .featureStore({ tenantId, actor: { id: 'u', roles: [] } }, { id: FEATURE, storage: capped })
        .collection('inspections');
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        store('tenant-a').create(`r${String(index)}`, { photos: true, wiring: true }),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
    const refusals = results.flatMap((result) =>
      result.status === 'rejected'
        ? [result.reason instanceof StorageError ? result.reason.code : String(result.reason)]
        : [],
    );
    expect(refusals).toHaveLength(15);
    expect(refusals.filter((code) => code !== 'record_limit' && code !== 'busy')).toEqual([]);
    expect((await store('tenant-a').list({ limit: 50 })).records).toHaveLength(5);
    // Tenant B's quota is its own.
    await expect(
      store('tenant-b').create('r0', { photos: true, wiring: true }),
    ).resolves.toMatchObject({
      version: 1,
    });
  });

  it('a cursor is only a record id: it cannot move a page into another tenant', async () => {
    const service = featureStorage(f.server);
    if (!service) throw new Error('no storage');
    await f.seed({ photos: true, wiring: true, notes: SECRET }, { tenantId: 'tenant-b' }, 'z1');
    const store = service
      .featureStore(TENANT_A, { id: FEATURE, storage: STORAGE })
      .collection('inspections');
    for (const cursor of [
      Buffer.from('../tenant-b/x').toString('base64url'),
      Buffer.from('z0/../../tenant-b').toString('base64url'),
      'ejA', // "z0", base64url without padding: a valid id, still tenant A only
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one case at a time
      const page = await store.list({ cursor }).catch((caught: unknown) => caught);
      expect(JSON.stringify(page)).not.toContain(SECRET);
    }
  });
});

describe('held: the submit route only acts for the session and the authoritative tree', () => {
  it('a submit for another tenant’s record writes the session tenant’s own record', async () => {
    await f.seed({ photos: true, wiring: true, notes: SECRET }, { tenantId: 'tenant-b' });
    const answer = await submit({
      formId: 'inspection',
      values: { photos: false, wiring: false },
      expectedVersion: 1,
    });
    // Tenant A has no record job_1: its version 1 does not exist.
    expect(answer.status).toBe(409);
    expect(JSON.stringify(answer.body)).not.toContain(SECRET);
    const dump = await f.storage.dump();
    const tenantB = [...dump].find(([key]) => key.includes('/tenant-b/') && key.includes('/r/'));
    expect(JSON.stringify(tenantB)).toContain(SECRET);
  });

  it.each([
    ['a value for a field the form does not have', { photos: true, wiring: true, extra: 1 }],
    ['a string for a checkbox', { photos: 'true', wiring: true }],
    ['an object for a text field', { photos: true, wiring: true, notes: { toString: 'x' } }],
    ['an option the select does not offer', { photos: true, wiring: true, result: 'maybe' }],
    ['a number outside the field bounds', { photos: true, wiring: true, count: 101 }],
    ['a float for an integer property', { photos: true, wiring: true, count: 1.5 }],
  ])('refuses %s without writing or running the action', async (_, values) => {
    const answer = await submit({ formId: 'inspection', values, expectedVersion: null });
    // 400: the protocol's own shape check (scalar values); 422: the form's field checks.
    expect([400, 422]).toContain(answer.status);
    expect(recordKeys()).toEqual([]);
    expect(f.authorizeRecord).not.toHaveBeenCalled();
    expect(f.runRecord).not.toHaveBeenCalled();
  });

  it('only form fields reach `form.*`: the action input is the template’s, nothing else', async () => {
    const answer = await submit({
      formId: 'inspection',
      values: { photos: true, wiring: false, notes: 'n' },
      expectedVersion: null,
    });
    expect(answer.status).toBe(200);
    expect(f.runRecord.mock.calls[0]?.[0].input).toEqual({
      jobId: 'job_1',
      complete: true,
      source: 'panel',
    });
  });

  it('`data.*` inputs come from the server’s own resolution, not from the body', async () => {
    const answer = await submit({
      buttonId: 'request-review',
      data: { job: { status: 'approved' } },
    });
    expect(answer.status).toBe(400);
    const ok = await submit({ buttonId: 'request-review' });
    expect(ok.status).toBe(200);
    expect(f.runReview.mock.calls[0]?.[0].input).toEqual({
      jobId: 'job_1',
      status: 'in_progress',
    });
  });

  it('a panel that no longer renders for the user writes nothing and runs nothing', async () => {
    f.authorizeJob.mockReturnValue(false);
    const answer = await submit({
      formId: 'inspection',
      values: { photos: true, wiring: true },
      expectedVersion: null,
    });
    expect(answer.status).toBe(404);
    expect(recordKeys()).toEqual([]);
    expect(f.authorizeRecord).not.toHaveBeenCalled();
    expect(await submit({ buttonId: 'request-review' })).toMatchObject({ status: 404 });
    expect(f.runReview).not.toHaveBeenCalled();
  });
});

describe('held: idempotency is per tenant and actor, and never skips authorize', () => {
  const press = { buttonId: 'request-review' };

  it('another actor reusing a key gets a conflict, never the first actor’s result', async () => {
    expect((await submit(press)).status).toBe(200);
    f.session = COLLEAGUE;
    const answer = await submit(press);
    expect(answer.status).toBe(409);
    expect(answer.body['code']).toBe('idempotency_conflict');
    expect(f.runReview).toHaveBeenCalledTimes(1);
  });

  it('the same key in another tenant is another entry', async () => {
    expect((await submit(press)).status).toBe(200);
    f.session = TENANT_B;
    expect((await submit(press)).status).toBe(200);
    expect(f.runReview).toHaveBeenCalledTimes(2);
    expect(systemKeys().map((key) => key.split('/')[4])).toEqual(['tenant-a', 'tenant-b']);
  });

  it('a replay is authorized again: a revoked actor gets no stored result', async () => {
    expect((await submit(press)).status).toBe(200);
    f.authorizeReview.mockReturnValue(false);
    const answer = await submit(press);
    expect(answer.status).toBe(403);
    expect(answer.body['code']).toBe('action_denied');
    expect(f.audits.map((event) => event.outcome)).toEqual(['succeeded', 'denied']);
  });

  it('refused calls are audited with a digest, never the input', async () => {
    f.authorizeRecord.mockReturnValue(false);
    const answer = await submit({
      formId: 'inspection',
      values: { photos: true, wiring: true, notes: SECRET },
      expectedVersion: null,
    });
    expect(answer.status).toBe(403);
    expect(recordKeys()).toEqual([]);
    expect(f.audits).toHaveLength(1);
    expect(f.audits[0]).toMatchObject({ outcome: 'denied', code: 'action_denied' });
    expect(JSON.stringify(f.audits)).not.toContain(SECRET);
  });

  it('host code with a malformed key is refused before anything runs', async () => {
    const service = featureStorage(f.server);
    expect(service).toBeDefined();
    const handle = f.server.action('jobs.extra', {
      version: '1.0.0',
      description: 'x',
      input: z.strictObject({}),
      output: z.strictObject({}),
      authorize: () => true,
      run: () => ({}),
    });
    const error = await handle
      .invoke({}, { context: TENANT_A, idempotencyKey: 'A'.repeat(32) })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActionError);
    expect(systemKeys()).toEqual([]);
  });
});
