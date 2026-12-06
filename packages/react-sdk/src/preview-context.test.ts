import { describe, expect, it } from 'vitest';

import { previewContextChoices, previewContextFor, previewResource } from './preview-context.ts';
import { PreviewRecordStore, previewPagePanel } from './preview-pages.ts';

const RESOURCES = {
  'jobs.list': {
    items: [
      { id: 'job-1', title: 'Rooftop array' },
      { id: 'job-2', name: 'Carport canopy' },
      { id: 'job-3' },
    ],
  },
};

const PAGE = {
  tree: {
    data: {
      job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } },
      check: { record: { collection: 'checklists', id: { bind: 'slot.recordId' } } },
      open: { query: { collection: 'checklists', where: {} } },
    },
  },
};

describe('which sample record a page is about', () => {
  it('answers a missing item resource from the list sample of the same entity', () => {
    expect(previewResource('jobs.get', { jobId: 'job-2' }, RESOURCES)).toEqual({
      id: 'job-2',
      name: 'Carport canopy',
    });
    expect(previewResource('jobs.get', { jobId: 'nope' }, RESOURCES)).toBeNull();
    expect(previewResource('people.get', { id: 'job-1' }, RESOURCES)).toBeNull();
    // Its own sample wins.
    expect(previewResource('jobs.get', { jobId: 'job-1' }, { ...RESOURCES, 'jobs.get': 7 })).toBe(
      7,
    );
  });

  it('lists the records each context key names, in words', () => {
    const records = {
      checklists: [
        {
          id: 'c-1',
          version: 1,
          createdAt: '',
          updatedAt: '',
          updatedBy: '',
          body: { name: 'Roof check' },
        },
      ],
    };
    expect(previewContextChoices(PAGE, records, RESOURCES)).toEqual([
      {
        key: 'jobId',
        noun: 'job',
        options: [
          { id: 'job-1', label: 'Rooftop array' },
          { id: 'job-2', label: 'Carport canopy' },
          { id: 'job-3', label: 'job-3' },
        ],
      },
      { key: 'recordId', noun: 'checklist', options: [{ id: 'c-1', label: 'Roof check' }] },
    ]);
  });

  it('keeps a context that names a sample record and replaces one that does not', () => {
    const choices = previewContextChoices(PAGE, { checklists: [] }, RESOURCES);
    expect(previewContextFor(choices, { jobId: 'job-2', recordId: 'x', other: 1 })).toEqual({
      jobId: 'job-2',
      recordId: 'x',
      other: 1,
    });
    expect(previewContextFor(choices, {})).toEqual({ jobId: 'job-1' });
  });
});

describe('a preview of a page that reads one host item', () => {
  it('reads it from the host’s list sample, as the Console’s review preview does', () => {
    const page = { id: 'job', slug: 'job', title: 'Job', tree: PAGE.tree };
    const panel = previewPagePanel(
      'f',
      { ...page, tree: { data: { job: PAGE.tree.data.job } } },
      new PreviewRecordStore({}),
      RESOURCES,
      { jobId: 'job-1' },
    );
    expect(panel).toMatchObject({ data: { job: { id: 'job-1', title: 'Rooftop array' } } });
  });
});
