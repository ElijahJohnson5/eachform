// Panels on host pages (Studio "Add something here"): a plan page on the reference app's job
// sidebar slot is checked as a panel and lowered into the manifest's `ui`.
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { previewOf } from '../preview.ts';
import { checkPlan } from './check.ts';
import { lowerPlan } from './lower.ts';

const eachform = new URL('../../../../apps/reference-field-service/eachform/', import.meta.url);
const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, eachform), 'utf8'));

const catalog = readJson('contracts/fieldservice.catalog.json');
const contract = readJson('contracts/fieldservice.contract.json');
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a fixture of known shape
const pins = (readJson('plans/equipment-management.plan.json') as { pins: unknown }).pins;

const SLOT = 'job.details.sidebar';

type Json = Record<string, unknown>;

/** Equipment kept per job: a panel in the job sidebar listing it, and a page that adds to it. */
function kitPlan(): Json {
  return {
    planVersion: 1,
    feature: { id: 'job-kit', version: '0.1.0' },
    pins,
    permissions: ['inspections.write', 'jobs.read'],
    collections: {
      kit: {
        access: 'job-anchored',
        anchor: { field: 'jobId', entity: 'job' },
        record: {
          type: 'object',
          additionalProperties: false,
          required: ['jobId', 'name'],
          properties: {
            jobId: { type: 'string', minLength: 1, maxLength: 128 },
            name: { type: 'string', minLength: 1, maxLength: 120 },
            holder: { type: 'string', maxLength: 120 },
          },
        },
        indexes: ['jobId'],
        maxRecordBytes: 4096,
        maxRecordsPerTenant: 10000,
      },
    },
    pages: {
      'kit-panel': {
        surface: SLOT,
        slug: 'kit-panel',
        title: 'Equipment on this job',
        view: {
          kind: 'list',
          collection: 'kit',
          where: { jobId: { context: 'jobId' } },
          fields: [
            { label: 'Item', value: { field: 'name' } },
            { label: 'Who has it', value: { field: 'holder' } },
          ],
          links: [
            { label: 'Add equipment', page: 'add-kit', context: { jobId: { context: 'jobId' } } },
            { label: 'Change', page: 'edit-kit', context: { recordId: { record: 'id' } } },
          ],
        },
      },
      'edit-kit': {
        surface: 'custom.page',
        slug: 'edit-kit',
        title: 'Change equipment',
        audience: { roles: ['supervisor', 'admin'] },
        view: {
          kind: 'edit',
          collection: 'kit',
          record: { context: 'recordId' },
          fields: [{ field: 'holder', label: 'Who has it' }],
        },
      },
      'add-kit': {
        surface: 'custom.page',
        slug: 'add-kit',
        title: 'Add equipment',
        audience: { roles: ['supervisor', 'admin'] },
        view: {
          kind: 'create',
          collection: 'kit',
          anchor: { context: 'jobId' },
          fields: [
            { field: 'name', label: 'Item' },
            { field: 'holder', label: 'Who has it' },
          ],
        },
      },
    },
  };
}

function pagesOf(plan: Json): Record<string, Json> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the fixture above
  return plan['pages'] as Record<string, Json>;
}

const errors = (plan: unknown) =>
  checkPlan({ plan, catalog, contract })
    .diagnostics.filter((d) => d.severity === 'error')
    .map((d) => [d.code, d.pointer]);

describe('a plan page on an authorable slot', () => {
  it('is a panel: checked, then lowered into the manifest ui with the slot required', () => {
    const result = checkPlan({ plan: kitPlan(), catalog, contract });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(result.ok).toBe(true);
    if (!result.ok || !result.plan) return;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference catalog
    const lowered = lowerPlan(result.plan, catalog as Parameters<typeof lowerPlan>[1]);
    const { manifest } = lowered;
    expect(Object.keys(manifest.pages ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual([
      'add-kit',
      'edit-kit',
    ]);
    expect(manifest.ui[SLOT]?.path).toBe('ui/kit-panel.json');
    expect(manifest.requires.slots).toEqual({ [SLOT]: '^1.0.0' });
    expect(manifest.requires.pageSurfaces).toEqual({ 'custom.page': '^1.0.0' });
    const file = lowered.files.find((f) => f.path === 'ui/kit-panel.json');
    const tree: unknown = JSON.parse(file?.text ?? 'null');
    expect(tree).toMatchObject({
      data: {
        view: { query: { collection: 'kit', where: { jobId: { bind: 'slot.jobId' } } } },
      },
      root: {
        type: 'stack',
        // A link that binds nothing of a row shows once, so an empty panel still offers it;
        // a row's own link stays on each row.
        children: [
          { type: 'text', value: 'Equipment on this job', tone: 'strong' },
          {
            type: 'list',
            item: {
              type: 'stack',
              children: [
                {},
                { type: 'link', label: 'Change', page: 'edit-kit', context: { recordId: {} } },
              ],
            },
          },
          {
            type: 'link',
            label: 'Add equipment',
            page: 'add-kit',
            context: { jobId: { bind: 'slot.jobId' } },
          },
        ],
      },
    });

    // The preview lists it with the pages, with its slot, so it previews in place.
    const preview = previewOf(lowered, undefined, result.plan);
    expect(preview.pages.map((page) => [page.id, page.slug, page.slot])).toEqual([
      ['add-kit', 'add-kit', null],
      ['edit-kit', 'edit-kit', null],
      ['kit-panel', 'kit-panel', SLOT],
    ]);
  });

  it('has no navigation and no audience of its own', () => {
    const plan = kitPlan();
    const panel = pagesOf(plan)['kit-panel'];
    if (panel) {
      panel['navigation'] = { label: 'Kit', order: 5 };
      panel['audience'] = { roles: ['supervisor'] };
    }
    expect(errors(plan)).toEqual([
      ['plan.panel.navigation', '/pages/kit-panel/navigation'],
      ['plan.panel.audience', '/pages/kit-panel/audience'],
    ]);
  });

  it('only shows: a form belongs on a page the panel links to', () => {
    const plan = kitPlan();
    const pages = pagesOf(plan);
    const add = pages['add-kit'];
    if (add) pages['kit-panel'] = { ...add, surface: SLOT, slug: 'kit-panel', audience: undefined };
    delete pages['kit-panel']?.['audience'];
    expect(errors(plan)).toContainEqual(['plan.panel.view_kind', '/pages/kit-panel/view/kind']);
  });

  it('is the only panel of the feature in its slot', () => {
    const plan = kitPlan();
    const pages = pagesOf(plan);
    pages['kit-panel-2'] = { ...pages['kit-panel'], slug: 'kit-panel-2' };
    expect(errors(plan)).toEqual([['plan.panel.slot_taken', '/pages/kit-panel-2/surface']]);
  });

  it('does not go in a replaceable region: the region takes a layout (ADR-0031)', () => {
    const plan = kitPlan();
    const panel = pagesOf(plan)['kit-panel'];
    if (panel) panel['surface'] = 'job.details.main';
    expect(errors(plan)).toContainEqual(['plan.panel.region', '/pages/kit-panel/surface']);
  });

  it('cannot be linked to: it has no address', () => {
    const plan = kitPlan();
    const add = pagesOf(plan)['add-kit'];
    if (add) {
      add['views'] = [
        { ...Object(add['view']), id: 'add' },
        {
          id: 'back',
          kind: 'list',
          collection: 'kit',
          where: { jobId: { context: 'jobId' } },
          fields: [{ label: 'Item', value: { field: 'name' } }],
          links: [{ label: 'Panel', page: 'kit-panel' }],
        },
      ];
      delete add['view'];
    }
    expect(errors(plan)).toEqual([['plan.link.panel', '/pages/add-kit/views/1/links/0/page']]);
  });

  it('needs the slot to be authorable', () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference catalog
    const closed = structuredClone(catalog) as { capabilities: Record<string, Json> };
    const slot = closed.capabilities[`slot:${SLOT}`];
    if (slot) slot['authorable'] = false;
    const result = checkPlan({ plan: kitPlan(), catalog: closed, contract });
    expect(result.diagnostics.map((d) => [d.code, d.pointer])).toContainEqual([
      'plan.capability.unavailable',
      '/pages/kit-panel/surface',
    ]);
  });
});
