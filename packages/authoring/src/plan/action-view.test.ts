// Action views (ADR-0018) against the reference app's committed catalog, contract and issue plan.
// The checker and the lowering are generic: these tests only pick the view by kind.
import { readFileSync } from 'node:fs';

import type { CapabilityCatalog, CollectionView, FeaturePlan } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { isCollectionView, pageViews } from './binding.ts';
import { checkPlan } from './check.ts';
import { lowerPlan } from './lower.ts';

const eachform = new URL('../../../../apps/reference-field-service/eachform/', import.meta.url);
const readJson = (url: URL): unknown => JSON.parse(readFileSync(url, 'utf8'));
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated by checkPlan
const catalog = readJson(
  new URL('contracts/fieldservice.catalog.json', eachform),
) as CapabilityCatalog;
const contract = readJson(new URL('contracts/fieldservice.contract.json', eachform));

function issuePlan(): FeaturePlan {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked by every test
  return readJson(new URL('plans/customer-issue-tracking.plan.json', eachform)) as FeaturePlan;
}

/** The plan's only action view (mutable, for variants). */
function actionView(plan: FeaturePlan): CollectionView {
  const views = Object.values(plan.pages).flatMap((page) =>
    page ? pageViews(page, '').map(({ view }) => view) : [],
  );
  const found = views.filter(
    (view): view is CollectionView => isCollectionView(view) && view.kind === 'action',
  );
  const [only] = found;
  if (found.length !== 1 || !only) throw new Error(`expected one action view, got ${found.length}`);
  return only;
}

/** Diagnostic codes and pointers of a variant of the issue plan. */
function variant(
  change: (view: CollectionView, plan: FeaturePlan) => void,
  inputCatalog: CapabilityCatalog = catalog,
): string[] {
  const plan = structuredClone(issuePlan());
  change(actionView(plan), plan);
  return checkPlan({ plan, catalog: inputCatalog, contract }).diagnostics.map(
    (d) => `${d.code} ${d.pointer}`,
  );
}

const at = '/pages/issue-status/views/2';

/** The form node with `id` anywhere in a lowered tree. */
function findForm(node: unknown, id: string): unknown {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findForm(child, id);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof node !== 'object' || node === null) return undefined;
  if (Reflect.get(node, 'type') === 'form' && Reflect.get(node, 'id') === id) return node;
  return findForm(Object.values(node), id);
}

describe('action views', () => {
  it('the issue plan resolves with a note: checked, lowered to a form with steps', () => {
    const result = checkPlan({ plan: issuePlan(), catalog, contract });
    expect(result.diagnostics).toEqual([]);
    const bundle = lowerPlan(issuePlan(), catalog);
    expect(bundle.manifest.requires.actions).toEqual({ 'jobs.addInternalNote': '^1.0.0' });
    expect(bundle.manifest.permissions).toEqual(['jobs.notes.write', 'jobs.read']);
    const file = bundle.files.find((f) => f.path === 'pages/issue-status.json');
    const tree: unknown = JSON.parse(file?.text ?? 'null');
    expect(tree).toMatchObject({
      data: { resolve: { record: { collection: 'issues', id: { bind: 'slot.recordId' } } } },
    });
    expect(findForm(tree, 'resolve')).toEqual({
      type: 'form',
      id: 'resolve',
      submit: {
        steps: [
          {
            id: 'resolve',
            transition: {
              record: 'resolve',
              field: 'status',
              from: ['open', 'in_progress'],
              to: 'resolved',
            },
          },
          {
            id: 'note',
            action: {
              name: 'jobs.addInternalNote',
              input: { jobId: { bind: 'data.resolve.body.jobId' }, text: { bind: 'form.note' } },
            },
          },
        ],
      },
      children: [
        { type: 'input', inputType: 'text', name: 'note', label: 'Internal note', maxLength: 500 },
      ],
      submitLabel: 'Resolve issue',
    });
  });

  it('a host input declared as `oneOf` choices is a select labelled by the provider, else in words', () => {
    const labelled = structuredClone(catalog);
    const schema = labelled.schemas['action.jobs.addInternalNote.input'];
    if (!schema || typeof schema['properties'] !== 'object' || schema['properties'] === null) {
      throw new Error('the catalog has jobs.addInternalNote');
    }
    Reflect.set(schema['properties'], 'text', {
      type: 'string',
      oneOf: [{ const: 'call_back', title: 'Call the customer back' }, { const: 'on_hold' }],
    });
    const checked = checkPlan({ plan: issuePlan(), catalog: labelled, contract });
    expect(checked.diagnostics.filter((d) => !d.code.startsWith('plan.pin.'))).toEqual([]);
    const file = lowerPlan(issuePlan(), labelled).files.find(
      (f) => f.path === 'pages/issue-status.json',
    );
    expect(findForm(JSON.parse(file?.text ?? 'null'), 'resolve')).toMatchObject({
      children: [
        {
          type: 'select',
          name: 'note',
          label: 'Internal note',
          options: [
            { value: 'call_back', label: 'Call the customer back' },
            { value: 'on_hold', label: 'On hold' },
          ],
        },
      ],
    });
  });

  it('a transition moves a state field of the record to another of its states', () => {
    expect(
      variant((view) => {
        const [move] = view.steps ?? [];
        if (move && 'transition' in move) move.transition.to = 'closed';
      }),
    ).toEqual([`plan.transition.value ${at}/steps/0/transition/to`]);
    expect(
      variant((view) => {
        const [move] = view.steps ?? [];
        if (move && 'transition' in move) move.transition.field = 'jobId';
      }),
    ).toEqual([`plan.transition.field ${at}/steps/0/transition/field`]);
    expect(
      variant((view) => {
        const [move] = view.steps ?? [];
        if (move && 'transition' in move) move.transition.from = ['open', 'resolved'];
      }),
    ).toEqual([`plan.transition.value ${at}/steps/0/transition/to`]);
  });

  it('a transition needs the access class to allow it', () => {
    const narrowed = structuredClone(catalog);
    const access =
      narrowed.catalogVersion === 2
        ? narrowed.storage?.surfaces['custom.page']?.accessClasses['job-anchored']
        : undefined;
    if (!access) throw new Error('the catalog offers job-anchored');
    const [first, ...rest] = access.operations.filter((op) => op !== 'transition');
    if (first === undefined) throw new Error('job-anchored allows more than transition');
    access.operations = [first, ...rest];
    const codes = variant(() => {}, narrowed);
    expect(codes).toContain(`plan.access.operation ${at}/steps/0/transition`);
  });

  it('an action step runs an authorable action the surface offers, with typed inputs', () => {
    // jobs.recordInspection is offered since ADR-0026; a provider that has not opted it in:
    const closed = structuredClone(catalog);
    const inspection = closed.capabilities['action:jobs.recordInspection'];
    if (!inspection) throw new Error('the catalog has jobs.recordInspection');
    inspection.authorable = false;
    expect(
      variant((view) => {
        const [, call] = view.steps ?? [];
        if (call && 'action' in call) call.action = 'jobs.recordInspection';
      }, closed),
    ).toContain(`plan.capability.unavailable ${at}/steps/1/action`);
    expect(
      variant((view) => {
        const [, call] = view.steps ?? [];
        if (call && 'action' in call) call.input['color'] = { const: 'red' };
      }),
    ).toEqual([`plan.binding.unknown_field ${at}/steps/1/input/color`]);
    expect(
      variant((view) => {
        const [, call] = view.steps ?? [];
        if (call && 'action' in call) call.input['jobId'] = { const: 7 };
      }),
    ).toEqual([`plan.binding.type_mismatch ${at}/steps/1/input/jobId/const`]);
  });

  it('every required input is bound, every form input feeds a step', () => {
    expect(
      variant((view) => {
        const [, call] = view.steps ?? [];
        if (call && 'action' in call) call.input = { jobId: { field: 'jobId' } };
      }),
    ).toEqual([
      `plan.binding.missing_required ${at}/steps/1/input`,
      `plan.field.unused ${at}/fields/0/input`,
    ]);
    expect(
      variant((view) => {
        const [, call] = view.steps ?? [];
        if (call && 'action' in call) call.input['text'] = { input: 'comment' };
      }),
    ).toEqual([`plan.field.unused ${at}/fields/0/input`, `plan.step.input_unknown ${at}/steps`]);
  });

  it('an action needs its permissions requested, and steps exist only on action views', () => {
    expect(
      variant((_view, plan) => {
        plan.permissions = ['jobs.read'];
      }),
    ).toEqual([`plan.permission.missing ${at}/steps/1/action`]);
    expect(
      variant((view, plan) => {
        const edit = plan.pages['issue-status']?.views?.[1];
        if (edit) Object.assign(edit, { steps: view.steps });
      }),
    ).toEqual(['plan.view.members /pages/issue-status/views/1/steps']);
  });
});
