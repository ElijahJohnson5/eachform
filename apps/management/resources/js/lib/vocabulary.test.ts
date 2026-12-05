import { describe, expect, it } from 'vitest';

import {
  capitalize,
  describeChanges,
  featureName,
  humanize,
  list,
  madeBy,
  staleMembers,
  staleReasons,
  summarize,
  tenantName,
} from './vocabulary.ts';

describe('names', () => {
  it('turns slugs and identifiers into words people recognize', () => {
    expect(featureName('equipment-management')).toBe('Equipment management');
    expect(featureName('studio-tenant-01a2b3')).toBe('A tenant’s own feature');
    expect(featureName('studio-tenant-01a2b3', 'Loaner tools')).toBe('Loaner tools');
    expect(humanize('serialNumber')).toBe('Serial number');
    expect(humanize('job_site.visits')).toBe('Job site visits');
  });

  it('names a tenant by its name, else by your id for it', () => {
    expect(tenantName({ externalId: 'tenant-a', name: 'Northwind Plumbing' })).toBe(
      'Northwind Plumbing',
    );
    expect(tenantName({ externalId: 'tenant-c', name: null })).toBe('tenant-c');
    expect(madeBy({ externalId: 'tenant-a', name: 'Northwind Plumbing' })).toBe(
      'Made by Northwind Plumbing',
    );
  });

  it('joins lists as a sentence', () => {
    expect(list([])).toBe('');
    expect(list(['a'])).toBe('a');
    expect(list(['a', 'b'])).toBe('a and b');
    expect(list(['a', 'b', 'c'])).toBe('a, b and c');
  });
});

describe('changes', () => {
  const summary = {
    pageTitles: { equipment: 'Equipment' },
    firstPublish: false,
    changes: [
      { kind: 'version', subject: 'feature', before: '1.0.0', after: '1.1.0' },
      { kind: 'page_added', subject: 'equipment', before: null, after: 'Equipment' },
      {
        kind: 'audience',
        subject: 'equipment',
        before: null,
        after: ['dispatcher', 'fieldTechnician'],
      },
      {
        kind: 'collection_fields',
        subject: 'equipment',
        before: { removed: ['notes'] },
        after: { added: ['serialNumber'] },
      },
      { kind: 'operations', subject: 'equipment', before: ['read'], after: ['read', 'create'] },
      { kind: 'permission_removed', subject: 'jobs.write', before: null, after: null },
    ],
  };

  it('describes each change as a sentence and leaves out the version bump', () => {
    expect(describeChanges(summary)).toEqual([
      { key: 'page_added:equipment:1', sentence: 'Adds the page “Equipment”', sign: 'add' },
      {
        key: 'audience:equipment:2',
        sentence:
          'Shows “Equipment” to dispatcher and field technician (was everyone the app lets in)',
        sign: 'change',
      },
      {
        key: 'collection_fields:equipment:3',
        sentence: 'Changes the equipment records: adds serial number; drops notes',
        sign: 'change',
      },
      {
        key: 'operations:equipment:4',
        sentence: 'Lets people open and add equipment records',
        sign: 'change',
      },
      {
        key: 'permission_removed:jobs.write:5',
        sentence: 'No longer needs the jobs.write permission',
        sign: 'remove',
      },
    ]);
  });

  it('summarizes a request in one sentence for lists', () => {
    expect(summarize(summary)).toBe('Adds the page “Equipment”, and 4 more changes.');
    expect(summarize({ ...summary, changes: [] })).toMatch(/^Nothing people see changes/);
    expect(summarize({ ...summary, changes: [], firstPublish: true })).toBe(
      'Turns the feature on for this tenant.',
    );
    expect(summarize(null)).toBe('Open the request to see what it changes.');
  });

  it('explains what made a request stale without naming binding members', () => {
    expect(staleReasons(['base', 'contract', 'artifact', 'manifest'])).toEqual([
      'the tenant’s installed revision changed',
      'your app’s active contract changed',
      'the revision itself changed',
    ]);
    expect(staleReasons(['somethingNew'])).toEqual(['something new changed']);
  });

  it('reads the members a stale request recorded', () => {
    expect(staleMembers('Changed since the request: base, contract.')).toEqual([
      'base',
      'contract',
    ]);
    expect(staleMembers('Something else')).toEqual([]);
    expect(staleMembers(null)).toEqual([]);
    expect(
      capitalize(staleReasons(staleMembers('Changed since the request: base.'))[0] ?? ''),
    ).toBe('The tenant’s installed revision changed');
  });
});
