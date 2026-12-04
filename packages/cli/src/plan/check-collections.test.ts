import { describe, expect, it } from 'vitest';

import { check, checkStorage, codes, notes, pageOf, viewOf } from './check-test-support.ts';
import type { PlanCheck, PlanDiagnostic } from './check.ts';
import { resourceView, storageHost } from './test-plans.ts';

// --- Collections and collection views (catalog version 2, ADR-0016) ----------------------------

/** The diagnostic with `code` at `pointer`, asserted to carry a usable alternative. */
function expectDiagnostic(result: PlanCheck, code: string, pointer: string): PlanDiagnostic {
  const found = result.diagnostics.find((d) => d.code === code && d.pointer === pointer);
  if (!found) throw new Error(`no ${code} at ${pointer}; got ${codes(result).join(', ')}`);
  expect(found.alternative.length).toBeGreaterThan(10);
  expect(found.message.length).toBeGreaterThan(10);
  return found;
}

describe('checkPlan with collections', () => {
  it('accepts a plan with two collections and list, create, detail and edit views', () => {
    const result = checkStorage();
    expect(codes(result)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('refuses unknown and other features’ collections, warns about unused ones', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'job-marks', 0).collection = 'pins';
      viewOf(plan, 'job-marks', 1).collection = 'feature-a/marks';
    });
    expect(
      expectDiagnostic(result, 'plan.collection.unknown', '/pages/job-marks/views/0/collection')
        .alternative,
    ).toContain('`marks`, `notes`');
    const foreign = expectDiagnostic(
      result,
      'plan.collection.foreign',
      '/pages/job-marks/views/1/collection',
    );
    expect(foreign.message).toContain('another feature');
    const unused = expectDiagnostic(result, 'plan.collection.unused', '/collections/marks');
    expect(unused.severity).toBe('warning');
  });

  it('refuses a record schema outside the feature-storage subset', () => {
    const result = checkStorage((plan) => {
      notes(plan).indexes = ['jobId', 'tags'];
    });
    expectDiagnostic(result, 'plan.collection.schema', '/collections/notes');
    const pattern = checkStorage((plan) => {
      const title = notes(plan).record.properties['title'];
      if (title) Object.assign(title, { pattern: '^a' });
    });
    // A regular expression is not part of the record schema subset: the plan schema refuses it.
    expect(pattern.diagnostics[0]?.code).toBe('plan.schema');
  });

  it('checks the anchor: a required string field naming an entity the access class anchors to', () => {
    const field = checkStorage((plan) => {
      notes(plan).anchor.field = 'priority';
    });
    expectDiagnostic(field, 'plan.anchor.field', '/collections/notes/anchor/field');
    const unknown = checkStorage((plan) => {
      notes(plan).anchor.entity = 'vehicle';
    });
    expect(
      expectDiagnostic(unknown, 'plan.anchor.unknown_entity', '/collections/notes/anchor/entity')
        .alternative,
    ).toContain('`job`');
    const mismatch = checkStorage((plan) => {
      notes(plan).anchor.entity = 'team';
    });
    expectDiagnostic(mismatch, 'plan.anchor.mismatch', '/collections/notes/anchor/entity');
  });

  it('refuses an anchor that does not come from the surface context naming the entity', () => {
    const literal = checkStorage((plan) => {
      viewOf(plan, 'job-notes', 1).anchor = { const: 'job_1' };
    });
    expect(literal.ok).toBe(false);
    expectDiagnostic(literal, 'plan.anchor.not_on_surface', '/pages/job-notes/views/1/anchor');
    const otherField = checkStorage((plan) => {
      viewOf(plan, 'job-notes', 1).anchor = { context: 'recordId' };
      viewOf(plan, 'job-notes', 0).where = { jobId: { context: 'recordId' } };
    });
    expectDiagnostic(otherField, 'plan.anchor.not_on_surface', '/pages/job-notes/views/1/anchor');
    expectDiagnostic(
      otherField,
      'plan.anchor.not_on_surface',
      '/pages/job-notes/views/0/where/jobId',
    );
    const missing = checkStorage((plan) => {
      delete viewOf(plan, 'job-notes', 1).anchor;
    });
    expectDiagnostic(missing, 'plan.anchor.not_on_surface', '/pages/job-notes/views/1');
  });

  it('refuses an access class the surface does not offer, and operations it does not allow', () => {
    const otherSurface = checkStorage((plan) => {
      pageOf(plan, 'job-marks').surface = 'other.page';
    });
    expectDiagnostic(
      otherSurface,
      'plan.access.unavailable',
      '/pages/job-marks/views/0/collection',
    );
    const unknownClass = checkStorage((plan) => {
      notes(plan).access = 'org-wide';
    });
    expect(
      expectDiagnostic(unknownClass, 'plan.access.unavailable', '/collections/notes/access')
        .alternative,
    ).toContain('`job-anchored`');
    const readOnly = checkStorage((plan) => {
      notes(plan).access = 'job-readonly';
    });
    const create = expectDiagnostic(
      readOnly,
      'plan.access.operation',
      '/pages/job-notes/views/1/kind',
    );
    expect(create.alternative).toContain('`list`, `detail`');
    expectDiagnostic(readOnly, 'plan.access.operation', '/pages/note-edit/views/1/kind');
  });

  it('explains that collections need a version 2 catalog', () => {
    const v1 = storageHost((catalog) => {
      catalog.catalogVersion = 1;
      delete catalog.storage;
    });
    const result = checkStorage(() => undefined, v1);
    expect(
      expectDiagnostic(result, 'plan.access.unavailable', '/collections/notes/access').alternative,
    ).toContain('version 2');
  });

  it('refuses view fields the record schema does not have, or cannot edit', () => {
    const result = checkStorage((plan) => {
      const list = viewOf(plan, 'job-notes', 0);
      list.fields = [{ label: 'Owner', value: { field: 'owner' } }];
      viewOf(plan, 'job-notes', 1).fields = [
        { field: 'title', label: 'Title' },
        { field: 'state', label: 'State' },
        { field: 'tags', label: 'Tags' },
        { field: 'jobId', label: 'Job' },
        { field: 'colour', label: 'Colour' },
        { field: 'title', label: 'Again' },
      ];
    });
    expectDiagnostic(result, 'plan.field.unknown', '/pages/job-notes/views/0/fields/0/value/field');
    const tags = expectDiagnostic(
      result,
      'plan.field.not_editable',
      '/pages/job-notes/views/1/fields/2/field',
    );
    expect(tags.message).toContain('array');
    expect(tags.alternative).toContain('`title`');
    const anchor = expectDiagnostic(
      result,
      'plan.field.not_editable',
      '/pages/job-notes/views/1/fields/3/field',
    );
    expect(anchor.message).toContain('anchor');
    expectDiagnostic(result, 'plan.field.unknown', '/pages/job-notes/views/1/fields/4/field');
    expectDiagnostic(result, 'plan.field.duplicate', '/pages/job-notes/views/1/fields/5/field');
  });

  it('refuses displayed values in forms, form fields in lists and bad option labels', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'job-notes', 0).fields = [{ field: 'title', label: 'Title' }];
      viewOf(plan, 'note-edit', 1).fields = [
        { label: 'Title', value: { field: 'title' } },
        { field: 'state', label: 'State', options: { archived: 'Archived' } },
        { field: 'priority', label: 'Priority', options: { one: 'One' } },
      ];
    });
    expect(result.ok).toBe(false);
    expectDiagnostic(result, 'plan.field.kind', '/pages/job-notes/views/0/fields/0');
    expectDiagnostic(result, 'plan.field.kind', '/pages/note-edit/views/1/fields/0');
    expectDiagnostic(result, 'plan.field.options', '/pages/note-edit/views/1/fields/1/options');
    expectDiagnostic(result, 'plan.field.options', '/pages/note-edit/views/1/fields/2/options');
  });

  it('refuses a create form that leaves required fields out', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'job-notes', 1).fields = [{ field: 'body', label: 'Body' }];
    });
    const missing = expectDiagnostic(
      result,
      'plan.create.missing_required',
      '/pages/job-notes/views/1/fields',
    );
    expect(missing.message).toContain('`title`, `state`');
    expect(missing.message).not.toContain('jobId');
  });

  it('fixes record fields of a create view with set, counted toward the required fields', () => {
    const result = checkStorage((plan) => {
      const add = viewOf(plan, 'job-notes', 1);
      add.fields = [{ field: 'title', label: 'Title' }];
      add.set = { state: { const: 'open' }, priority: { const: 3 }, done: { const: false } };
    });
    expect(codes(result)).toEqual([]);
    expect(result.ok).toBe(true);
    // Without the fixed state, the form misses a required field.
    const missing = checkStorage((plan) => {
      const add = viewOf(plan, 'job-notes', 1);
      add.fields = [{ field: 'title', label: 'Title' }];
      add.set = { priority: { const: 3 } };
    });
    const diagnostic = expectDiagnostic(
      missing,
      'plan.create.missing_required',
      '/pages/job-notes/views/1/fields',
    );
    expect(diagnostic.message).toContain('`state`');
    expect(diagnostic.alternative).toContain('set');
  });

  it('refuses set values the record cannot hold, the anchor, form fields and unknown fields', () => {
    const result = checkStorage((plan) => {
      notes(plan).record.properties['body'] = { type: 'string', maxLength: 10 };
      const add = viewOf(plan, 'job-notes', 1);
      add.fields = [{ field: 'title', label: 'Title' }];
      add.set = {
        state: { const: 'archived' },
        priority: { const: 9 },
        done: { const: 'yes' },
        body: { const: 'x'.repeat(11) },
        jobId: { const: 'job_1' },
        title: { const: 'Fixed' },
        colour: { const: 'red' },
      };
    });
    expect(result.ok).toBe(false);
    const at = '/pages/job-notes/views/1/set';
    expect(expectDiagnostic(result, 'plan.set.value', `${at}/state/const`).alternative).toContain(
      'one of "open", "closed"',
    );
    expect(expectDiagnostic(result, 'plan.set.value', `${at}/priority/const`).message).toContain(
      'more than 5',
    );
    expect(expectDiagnostic(result, 'plan.set.value', `${at}/done/const`).message).toContain(
      'takes boolean, not string',
    );
    expect(expectDiagnostic(result, 'plan.set.value', `${at}/body/const`).message).toContain(
      'longer than 10 characters',
    );
    expectDiagnostic(result, 'plan.set.anchor', `${at}/jobId`);
    expectDiagnostic(result, 'plan.set.form_field', `${at}/title`);
    expect(
      expectDiagnostic(result, 'plan.set.unknown_field', `${at}/colour`).alternative,
    ).toContain('`body`');
    // Every fixed field counts as covered: no missing-required on top.
    expect(codes(result).filter((c) => c.startsWith('plan.create.missing_required'))).toEqual([]);
    // Arrays cannot be fixed by a literal; null is not a record value.
    const shapes = checkStorage((plan) => {
      const add = viewOf(plan, 'job-notes', 1);
      add.fields = [
        { field: 'title', label: 'Title' },
        { field: 'state', label: 'State' },
      ];
      add.set = { tags: { const: 'a' }, body: { const: null } };
    });
    expect(expectDiagnostic(shapes, 'plan.set.value', `${at}/tags/const`).message).toContain(
      'takes array',
    );
    expect(expectDiagnostic(shapes, 'plan.set.value', `${at}/body/const`).message).toContain(
      'not null',
    );
  });

  it('takes set only on create views', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'note-edit', 1).set = { done: { const: true } };
      viewOf(plan, 'open-notes', 0).set = { done: { const: true } };
    });
    expect(result.ok).toBe(false);
    expectDiagnostic(result, 'plan.view.members', '/pages/note-edit/views/1/set');
    expectDiagnostic(result, 'plan.view.members', '/pages/open-notes/view/set');
  });

  it('refuses queries on fields without an index', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'open-notes', 0).where = { priority: { const: 1 } };
    });
    expect(
      expectDiagnostic(result, 'plan.query.not_indexed', '/pages/open-notes/view/where/priority')
        .alternative,
    ).toContain('`jobId`, `state`');
    const literal = checkStorage((plan) => {
      viewOf(plan, 'open-notes', 0).where = { state: { const: 'archived' } };
    });
    expectDiagnostic(literal, 'plan.binding.type_mismatch', '/pages/open-notes/view/where/state');
  });

  it('needs detail and edit records from the surface record context', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'note-edit', 0).record = { context: 'jobId' };
      delete viewOf(plan, 'note-edit', 1).record;
    });
    expect(
      expectDiagnostic(result, 'plan.view.record_context', '/pages/note-edit/views/0/record')
        .alternative,
    ).toContain('recordId');
    expectDiagnostic(result, 'plan.view.record_context', '/pages/note-edit/views/1');
  });

  it('refuses members a view kind does not take, and record fields where there is no record', () => {
    const result = checkStorage((plan) => {
      viewOf(plan, 'note-edit', 1).where = { state: { const: 'open' } };
      viewOf(plan, 'job-notes', 1).links = [
        { label: 'Back', page: 'job-notes', context: { jobId: { field: 'jobId' } } },
      ];
    });
    expectDiagnostic(result, 'plan.view.members', '/pages/note-edit/views/1/where');
    expectDiagnostic(
      result,
      'plan.view.members',
      '/pages/job-notes/views/1/links/0/context/jobId/field',
    );
    const resource = check((plan) => {
      const list = plan.pages['list'];
      if (list) resourceView(list).fields = [{ label: 'Id', value: { record: 'id' } }];
    });
    expect(codes(resource)).toContain('plan.view.members /pages/list/view/fields/0/value');
  });

  it('checks view ids and the forms a page holds', () => {
    const result = checkStorage((plan) => {
      const views = pageOf(plan, 'job-marks').views ?? [];
      delete views[0]?.id;
      const [, add] = views;
      if (add) add.id = 'items';
      const job = pageOf(plan, 'job-notes').views ?? [];
      const [, create] = job;
      if (create) create.id = 'items';
    });
    expect(result.ok).toBe(false);
    expectDiagnostic(result, 'plan.view.id', '/pages/job-marks/views/0');
    expectDiagnostic(result, 'plan.view.id', '/pages/job-notes/views/1/id');
    const oneForm = storageHost((catalog) => {
      if (catalog.catalogVersion === 2 && catalog.storage)
        catalog.storage.limits['formsPerPage'] = 1;
    });
    const forms = checkStorage((plan) => {
      const page = pageOf(plan, 'job-notes');
      page.views = [
        ...(page.views ?? []),
        {
          id: 'more',
          kind: 'create',
          collection: 'notes',
          anchor: { context: 'jobId' },
          fields: [
            { field: 'title', label: 'Title' },
            { field: 'state', label: 'State' },
          ],
        },
      ];
    }, oneForm);
    expectDiagnostic(forms, 'plan.view.forms', '/pages/job-notes/views');
  });

  it('checks links: the target page and its route context', () => {
    const result = checkStorage((plan) => {
      const list = viewOf(plan, 'job-notes', 0);
      list.links = [
        { label: 'Edit', page: 'note-change', context: { recordId: { record: 'id' } } },
        { label: 'Other', page: 'note-edit', context: { noteId: { record: 'id' } } },
        { label: 'Count', page: 'note-edit', context: { recordId: { field: 'priority' } } },
      ];
    });
    expect(
      expectDiagnostic(result, 'plan.link.unknown_page', '/pages/job-notes/views/0/links/0/page')
        .alternative,
    ).toContain('`note-edit`');
    expect(
      expectDiagnostic(
        result,
        'plan.link.context',
        '/pages/job-notes/views/0/links/1/context/noteId',
      ).alternative,
    ).toContain('`recordId`');
    expectDiagnostic(
      result,
      'plan.binding.type_mismatch',
      '/pages/job-notes/views/0/links/2/context/recordId',
    );
  });

  it('refuses navigation to a page whose views read the route context', () => {
    const result = checkStorage((plan) => {
      pageOf(plan, 'job-notes').navigation = { label: 'Notes', order: 1 };
    });
    expect(result.ok).toBe(false);
    expectDiagnostic(result, 'plan.navigation.requires_context', '/pages/job-notes/navigation');
  });

  it('gives every collection diagnostic a stable code, a pointer and an alternative', () => {
    const result = checkStorage((plan) => {
      notes(plan).anchor.entity = 'vehicle';
      notes(plan).access = 'job-readonly';
      viewOf(plan, 'job-notes', 1).fields = [{ field: 'tags', label: 'Tags' }];
      viewOf(plan, 'open-notes', 0).where = { body: { const: 'x' } };
    });
    expect(result.ok).toBe(false);
    for (const d of result.diagnostics) {
      expect(d.code).toMatch(/^plan\.[a-z_.]+$/);
      expect(d.pointer).toMatch(/^(\/[^/]+)*$/);
      expect(d.alternative.length).toBeGreaterThan(10);
    }
  });

  it('does not depend on feature or collection names', () => {
    const renamed = checkStorage((plan) => {
      plan.feature.id = 'something-else';
    });
    expect(codes(renamed)).toEqual(codes(checkStorage()));
  });
});
