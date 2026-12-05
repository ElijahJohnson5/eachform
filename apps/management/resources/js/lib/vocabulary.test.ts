import { describe, expect, it } from 'vitest';

import {
  capitalize,
  describeChanges,
  featureName,
  grantsSentence,
  humanize,
  list,
  madeBy,
  permissionPhrase,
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

describe('permissions', () => {
  it('phrases a permission id as what it lets a feature do', () => {
    expect(permissionPhrase('jobs.read')).toBe('read jobs');
    expect(permissionPhrase('inspections.write')).toBe('change inspections');
    expect(permissionPhrase('pages.show')).toBe('show pages');
    expect(permissionPhrase('jobs.internalNotes.archive')).toBe('archive jobs internal notes');
    expect(permissionPhrase('billing')).toBe('use billing');
  });

  it('says what an installation may do in one sentence', () => {
    expect(grantsSentence([])).toBe('Reads nothing from your app.');
    expect(grantsSentence(['jobs.read', 'inspections.write'])).toBe(
      'Can read jobs and change inspections.',
    );
  });
});

describe('changes', () => {
  const summary = {
    pageTitles: { equipment: 'Equipment' },
    permissions: { 'inspections.write': 'Record an installation inspection of a job.' },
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
      {
        kind: 'permission_added',
        subject: 'inspections.write',
        before: null,
        after: 'inspections.write',
      },
      { kind: 'permission_added', subject: 'jobs.read', before: null, after: 'jobs.read' },
    ],
  };

  it('names the choices a change adds to a choice field', () => {
    expect(
      describeChanges({
        ...summary,
        changes: [
          {
            kind: 'collection_fields',
            subject: 'jobTasks',
            before: { version: 1, removed: [] },
            after: {
              version: 2,
              added: [],
              choices: [{ field: 'Priority', values: ['Urgent'] }],
            },
          },
        ],
      }),
    ).toEqual([
      {
        key: 'collection_fields:jobTasks:0',
        sentence: 'Changes the job tasks records: adds the choice “Urgent” to “Priority”',
        sign: 'change',
      },
    ]);
  });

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
        sentence: 'No longer needs to change jobs',
        sign: 'remove',
      },
      {
        key: 'permission_added:inspections.write:6',
        sentence:
          'Asks to change inspections, which your app describes as “Record an installation inspection of a job”',
        sign: 'add',
      },
      {
        key: 'permission_added:jobs.read:7',
        sentence: 'Asks to read jobs',
        sign: 'add',
      },
    ]);
  });

  it('summarizes a request in one sentence for lists', () => {
    expect(summarize(summary)).toBe('Adds the page “Equipment”, and 6 more changes.');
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
