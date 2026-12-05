import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DOCUMENT_NAMES, explainSchema, validateSchema } from './index.ts';
import type { FeaturePlan } from './index.ts';
import { stageOf } from './testing.ts';

const fixturesUrl = new URL('../../../protocol/fixtures/', import.meta.url);
const fixture = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, fixturesUrl), 'utf8'));

const expectations: { invalid: Record<string, { stage: string }> } = JSON.parse(
  readFileSync(new URL('expectations.json', fixturesUrl), 'utf8'),
);

/** The valid plan with a job-notes page (list `notes`, create `add`) and a note-edit page. */
function plan(): FeaturePlan {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a valid fixture of this type
  return fixture('valid/feature-plan/collections.json') as FeaturePlan;
}

function page(value: FeaturePlan, id: string): NonNullable<FeaturePlan['pages'][string]> {
  const found = value.pages[id];
  if (!found) throw new Error(`no page ${id}`);
  return found;
}

function firstView(value: FeaturePlan, id: string): object {
  const view = page(value, id).views?.[0] ?? page(value, id).view;
  if (!view) throw new Error(`no view on ${id}`);
  return view;
}

/** Applies `edit` to a fresh copy of the valid collections plan and explains it. */
function explainPlan(edit: (value: FeaturePlan) => void) {
  const value = plan();
  edit(value);
  return explainSchema('feature-plan', value);
}

describe('explainSchema', () => {
  it('finds nothing to explain in a valid document', () => {
    expect(explainSchema('feature-plan', plan())).toEqual([]);
    expect(explainSchema('feature-plan', fixture('valid/feature-plan/create-set.json'))).toEqual(
      [],
    );
  });

  it('names an unknown member and points at it', () => {
    const problems = explainPlan((value) => {
      Object.assign(page(value, 'job-notes'), {
        navigation: { label: 'Notes', order: 1, placement: 'main' },
      });
    });
    expect(problems).toEqual([
      {
        pointer: '/pages/job-notes/navigation/placement',
        keyword: 'additionalProperties',
        message: "must NOT have additional property 'placement'",
        property: 'placement',
        expected: ['label', 'order'],
        schemaTitle: 'NavigationEntry',
      },
    ]);
  });

  it('reports every distinct problem, each once, with its own pointer', () => {
    const problems = explainPlan((value) => {
      Object.assign(page(value, 'job-notes'), { navigation: { label: 'Notes' } });
      Object.assign(page(value, 'note-edit'), {
        navigation: { label: 'Edit', order: 2, placement: 'main' },
      });
      // An enum without `type`: every one of the six field alternatives misses `type`.
      const notes = value.collections?.['notes'];
      if (notes) Object.assign(notes.record.properties, { state: { enum: ['open', 'done'] } });
    });
    expect(problems.map((p) => `${p.pointer} ${p.message}`)).toEqual([
      "/pages/job-notes/navigation must have required property 'order'",
      "/pages/note-edit/navigation/placement must NOT have additional property 'placement'",
      "/collections/notes/record/properties/state must have required property 'type'",
    ]);
  });

  it('explains a failed oneOf by the alternative the value is closest to', () => {
    // A collection view with an unknown member: the collection view, not the resource view
    // (which would say `source` is missing).
    const collection = explainPlan((value) => {
      Object.assign(firstView(value, 'job-notes'), { orderBy: 'title' });
    });
    expect(collection).toEqual([
      expect.objectContaining({
        pointer: '/pages/job-notes/views/0/orderBy',
        keyword: 'additionalProperties',
        property: 'orderBy',
        schemaTitle: 'CollectionView',
      }),
    ]);
    // A resource view with an unknown member: the resource view.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a valid fixture of this type
    const open = fixture('valid/feature-plan/open-jobs.json') as FeaturePlan;
    Object.assign(firstView(open, 'open-jobs'), { orderBy: 'title' });
    expect(explainSchema('feature-plan', open)).toEqual([
      expect.objectContaining({
        pointer: '/pages/open-jobs/view/orderBy',
        property: 'orderBy',
        schemaTitle: 'ResourceView',
      }),
    ]);
  });

  it('merges alternatives that fail for one reason each', () => {
    const literal = explainPlan((value) => {
      Object.assign(firstView(value, 'job-notes'), {
        where: { jobId: { context: 'jobId' }, state: { const: ['open', 'done'] } },
      });
    });
    expect(literal).toEqual([
      {
        pointer: '/pages/job-notes/views/0/where/state/const',
        keyword: 'type',
        message: 'must be string, number, boolean or null',
        expected: ['string', 'number', 'boolean', 'null'],
      },
    ]);
    expect(explainSchema('feature-plan', fixture('invalid/feature-plan/no-view.json'))).toEqual([
      expect.objectContaining({
        pointer: '/pages/note-edit',
        keyword: 'required',
        message: "must have one of 'view', 'views'",
        expected: ['view', 'views'],
      }),
    ]);
    expect(
      explainSchema('feature-plan', fixture('invalid/feature-plan/view-and-views.json')),
    ).toEqual([
      expect.objectContaining({
        pointer: '/pages/note-edit',
        keyword: 'oneOf',
        message: "must have exactly one of 'view', 'views', not several",
      }),
    ]);
  });

  it('explains every schema-stage invalid fixture of every document', () => {
    const schemaInvalid = Object.entries(expectations.invalid).filter(
      ([path, { stage }]) => stage === 'schema' && path.endsWith('.json'),
    );
    expect(schemaInvalid.length).toBeGreaterThan(50);
    for (const [path] of schemaInvalid) {
      const name = path.split('/')[1] ?? '';
      const document = DOCUMENT_NAMES.find((known) => known === name);
      if (document === undefined) continue;
      const value = fixture(path);
      // Only what the schema stage itself rejects (some fixtures fail earlier stages in parse).
      if (stageOf(() => validateSchema(document, value)) !== 'schema') continue;
      const problems = explainSchema(document, value);
      expect({ path, explained: problems.length > 0 }).toEqual({ path, explained: true });
    }
  });
});
