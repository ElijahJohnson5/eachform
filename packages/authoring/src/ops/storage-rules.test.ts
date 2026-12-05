import type { FeaturePlan } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { storageIssues } from './storage-rules.ts';
import { apply, applied, blank, equipment, errors } from './test-support.ts';

/** `equipment` with `change` applied to a copy of its collection. */
function changed(change: (plan: FeaturePlan) => void): FeaturePlan {
  const plan = structuredClone(equipment);
  change(plan);
  return plan;
}

describe('storage rules against the published revision', () => {
  it('a replacement plan cannot drop or change what records may hold', () => {
    const dropped = changed((plan) => {
      delete plan.collections;
      for (const page of ['job-equipment', 'equipment-edit', 'equipment-attention'])
        delete plan.pages[page];
      const first = plan.pages['equipment']?.views?.[0];
      if (first && 'links' in first) delete first.links;
    });
    expect(errors(apply(equipment, [{ op: 'replacePlan', plan: dropped }], equipment))).toEqual([
      '0 ops.storage.collection_removed',
    ]);
    const longer = changed((plan) => {
      const serial = plan.collections?.['equipment']?.record.properties['serial'];
      if (serial?.type === 'string') serial.maxLength = 128;
    });
    expect(errors(apply(equipment, [{ op: 'replacePlan', plan: longer }], equipment))).toEqual([
      '0 ops.storage.property_changed',
    ]);
    // Never published: anything goes.
    expect(apply(equipment, [{ op: 'replacePlan', plan: longer }], null).ok).toBe(true);
  });

  it('raising the collection version is the build’s job: an additive change has no issue', () => {
    const added = changed((plan) => {
      const record = plan.collections?.['equipment']?.record;
      if (record) record.properties['assetTag'] = { type: 'string' };
    });
    expect(storageIssues(equipment, added)).toEqual([]);
    expect(storageIssues(equipment, equipment)).toEqual([]);
    expect(storageIssues(null, blank)).toEqual([]);
  });

  it('an issue the draft already had does not block later batches', () => {
    const indexed = applied(equipment, [
      { op: 'setIndexes', collection: 'equipment', indexes: ['jobId', 'status', 'serial'] },
    ]).plan;
    expect(storageIssues(equipment, indexed)).toEqual([
      { code: 'index_on_existing_field', at: 'equipment.serial' },
    ]);
    const next = apply(
      indexed,
      [{ op: 'setPageTitle', page: 'equipment', title: 'Jobs' }],
      equipment,
    );
    expect(next.ok).toBe(true);
  });
});
