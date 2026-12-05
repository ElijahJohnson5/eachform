// The checker and the lowering against the reference app's committed catalog, contract and plans
// (apps/reference-field-service/eachform), plus verbatim authoring inputs recorded in
// docs/phase0 (`regressions/`) as regression fixtures for the schema-stage diagnostics. Nothing in
// the checker or the lowering branches on these features: the tests only pick views by kind.
import { readFileSync } from 'node:fs';

import { validateValue } from '@eachform/protocol';
import type { CollectionView, FeaturePlan, UiTree } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { isCollectionView, pageViews } from './binding.ts';
import { checkPlan } from './check.ts';
import type { PlanCheck } from './check.ts';
import { lowerPlan } from './lower.ts';
import type { LoweredBundle } from './lower.ts';

const eachform = new URL('../../../../apps/reference-field-service/eachform/', import.meta.url);
const readJson = (url: URL): unknown => JSON.parse(readFileSync(url, 'utf8'));

const catalog = readJson(new URL('contracts/fieldservice.catalog.json', eachform));
const contract = readJson(new URL('contracts/fieldservice.contract.json', eachform));

const PLANS = ['customer-issue-tracking', 'equipment-management', 'scheduled-jobs'] as const;

function plan(name: (typeof PLANS)[number]): FeaturePlan {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked by every test first
  return readJson(new URL(`plans/${name}.plan.json`, eachform)) as FeaturePlan;
}

const regression = (name: string): unknown =>
  readJson(new URL(`regressions/${name}.plan.json`, import.meta.url));

const check = (value: unknown): PlanCheck => checkPlan({ plan: value, catalog, contract });

function lowered(value: FeaturePlan): LoweredBundle {
  const result = check(value);
  if (!result.ok || !result.plan) {
    throw new Error(`plan has errors: ${result.diagnostics.map((d) => d.code).join(', ')}`);
  }
  validateValue('capability-catalog', catalog);
  return lowerPlan(result.plan, catalog);
}

/** The plan's only create view, with the id of its page. */
function createView(value: FeaturePlan): { pageId: string; view: CollectionView } {
  const found = Object.entries(value.pages).flatMap(([pageId, page]) =>
    page
      ? pageViews(page, '').flatMap(({ view }) =>
          isCollectionView(view) && view.kind === 'create' ? [{ pageId, view }] : [],
        )
      : [],
  );
  const [only] = found;
  if (found.length !== 1 || !only) throw new Error(`expected one create view, got ${found.length}`);
  return only;
}

/** The view's fields without the form field for `name` (a form keeps at least one field). */
function withoutField(view: CollectionView, name: string): CollectionView['fields'] {
  const [first, ...rest] = view.fields.filter(
    (field) => !('field' in field) || field.field !== name,
  );
  if (first === undefined) throw new Error('a form needs a field');
  return [first, ...rest];
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The `createRecord.set` and control names of form `id` in a lowered page tree. */
function form(tree: UiTree, id: string): { set: unknown; controls: string[] } {
  const stack: unknown[] = [tree.root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      stack.push(...node);
      continue;
    }
    if (!isObject(node)) continue;
    if (node['type'] === 'form' && node['id'] === id) {
      const submit = node['submit'];
      const create = isObject(submit) ? submit['createRecord'] : undefined;
      const children = Array.isArray(node['children']) ? node['children'] : [];
      return {
        set: isObject(create) ? create['set'] : undefined,
        controls: children.flatMap((child) =>
          isObject(child) && typeof child['name'] === 'string' ? [child['name']] : [],
        ),
      };
    }
    stack.push(...Object.values(node));
  }
  throw new Error(`no form ${id}`);
}

function treeOf(bundle: LoweredBundle, pageId: string): UiTree {
  const text = bundle.files.find((file) => file.path === `pages/${pageId}.json`)?.text;
  if (text === undefined) throw new Error(`no page ${pageId}`);
  const tree: unknown = JSON.parse(text);
  validateValue('ui-tree', tree);
  return tree;
}

describe('the reference app’s plans', () => {
  it.each(PLANS)('%s checks without errors', (name) => {
    const result = check(plan(name));
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  // The lowering is a compatibility promise (ADR-0015): the M3 slice 5 catalog change (an
  // authorable hook, ADR-0022) re-pinned these plans without changing a byte of their bundles.
  it.each([
    [
      'customer-issue-tracking',
      'sha256:2ebe052c9b76ebf17eadb06937e394dd7bf6025d09689a9a652037af29088c96',
    ],
    [
      'equipment-management',
      'sha256:8dd766649bf079cc761960dfad8a7b0789974230b87ea8e5d5e0e5c6eb7bdffe',
    ],
    ['scheduled-jobs', 'sha256:1cdba96815b4e24557da52ecb4ddb4497cbda1268a34e465802ca17b0068104e'],
  ] as const)('%s lowers to the same manifest digest as before guards existed', (name, digest) => {
    expect(lowered(plan(name)).manifestDigest).toBe(digest);
  });

  it('Customer Issue Tracking fixes a new issue’s status: no control, `open` in createRecord.set', () => {
    const issues = plan('customer-issue-tracking');
    const { pageId, view } = createView(issues);
    expect(view.set).toEqual({ status: { const: 'open' } });
    const { set, controls } = form(treeOf(lowered(issues), pageId), view.id ?? 'view');
    expect(set).toEqual({ jobId: { bind: 'slot.jobId' }, status: 'open' });
    expect(controls).toEqual(['summary', 'details', 'category', 'severity']);
  });

  it('Equipment Management: a variant fixing the status checks and lowers', () => {
    const equipment = plan('equipment-management');
    const { pageId, view } = createView(equipment);
    const before = form(treeOf(lowered(equipment), pageId), view.id ?? 'view');
    expect(before.set).toEqual({ jobId: { bind: 'slot.jobId' } });
    expect(before.controls).toContain('status');

    view.fields = withoutField(view, 'status');
    view.set = { status: { const: 'ok' } };
    const after = form(treeOf(lowered(equipment), pageId), view.id ?? 'view');
    expect(after.set).toEqual({ jobId: { bind: 'slot.jobId' }, status: 'ok' });
    expect(after.controls).toEqual(before.controls.filter((name) => name !== 'status'));
  });

  it.each([
    ['equipment-management', 'broken', '"ok", "needs_attention", "out_of_service"'],
    ['customer-issue-tracking', 'closed', '"open", "in_progress", "resolved"'],
  ] as const)('%s: a constant outside the field’s enum is refused', (name, value, allowed) => {
    const variant = plan(name);
    const { pageId, view } = createView(variant);
    view.fields = withoutField(view, 'status');
    view.set = { status: { const: value } };
    const result = check(variant);
    expect(result.ok).toBe(false);
    const index = variant.pages[pageId]?.views?.indexOf(view);
    const pointer = `/pages/${pageId}/views/${String(index)}/set/status/const`;
    const diagnostic = result.diagnostics.find((d) => d.pointer === pointer);
    expect(diagnostic).toMatchObject({ code: 'plan.set.value', severity: 'error' });
    expect(diagnostic?.message).toBe(
      `\`status\` cannot be fixed to "${value}": it is not one of ${allowed}`,
    );
    expect(diagnostic?.alternative).toBe(
      `Fix \`status\` to one of ${allowed}, or ask for it with a form field.`,
    );
  });

  it.each(['equipment-management', 'customer-issue-tracking'] as const)(
    '%s: the anchor, a form field or an unknown field cannot be fixed',
    (name) => {
      const variant = plan(name);
      const { view } = createView(variant);
      const asked = view.fields.flatMap((field) => ('field' in field ? [field.field] : []));
      const [firstAsked] = asked;
      if (firstAsked === undefined) throw new Error('no form field');
      view.set = {
        ...view.set,
        jobId: { const: 'job_1' },
        [firstAsked]: { const: 'x' },
        unknownField: { const: 1 },
      };
      const codes = check(variant).diagnostics.map((d) => d.code);
      expect(codes).toEqual(
        expect.arrayContaining([
          'plan.set.anchor',
          'plan.set.form_field',
          'plan.set.unknown_field',
        ]),
      );
    },
  );
});

const lines = (result: PlanCheck) =>
  result.diagnostics.map((d) => `${d.code} at ${d.pointer}: ${d.message} | ${d.alternative}`);

describe('schema diagnostics on verbatim authoring inputs (docs/phase0)', () => {
  it('authoring experiment round 2: each unknown member and the field without type, once', () => {
    expect(lines(check(regression('authoring-round-2')))).toEqual([
      "plan.schema at /pages/safety/navigation/placement: must NOT have additional property 'placement' | Remove `placement`: NavigationEntry takes `label`, `order`.",
      "plan.schema at /pages/unresolved/navigation/placement: must NOT have additional property 'placement' | Remove `placement`: NavigationEntry takes `label`, `order`.",
      "plan.schema at /collections/hazards/record/properties/severity: must have required property 'type' | Add `type`: StringField takes `type`, `title`, `description`, `enum`, `const`, `minLength`, `maxLength`, `kind`, `entity`.",
    ]);
  });

  it('authoring experiment round 3: an enum without type is one diagnostic, not five', () => {
    expect(lines(check(regression('authoring-round-3')))).toEqual([
      "plan.schema at /collections/hazards/record/properties/severity: must have required property 'type' | Add `type`: StringField takes `type`, `title`, `description`, `enum`, `const`, `minLength`, `maxLength`, `kind`, `entity`.",
    ]);
  });

  it('phase B: the create view with set is now a valid plan, the committed issue plan before M3 slice 2', () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked below
    const recorded = regression('issues-create-set') as FeaturePlan;
    // Re-pinned: the recorded input was written against the catalog of its day.
    const input: FeaturePlan = { ...recorded, pins: plan('customer-issue-tracking').pins };
    const attempt = check(input);
    expect(attempt.diagnostics).toEqual([]);
    expect(attempt.ok).toBe(true);
    // The committed plan less what M3 slice 2 added (version, permission, the resolve view).
    const before = structuredClone(plan('customer-issue-tracking'));
    before.feature = { ...before.feature, ...recorded.feature };
    before.permissions = ['jobs.read'];
    expect(before.pages['issue-status']?.views?.pop()?.id).toBe('resolve');
    expect(lowered(input).manifestDigest).toBe(lowered(before).manifestDigest);
  });

  it('phase B: a sort written as a bare field name is explained by the sort it should be', () => {
    // Recorded before lists could sort (ADR-0035); now `sort` is a member, so the bare name is the
    // problem, and the alternative names what a sort takes.
    const result = check(regression('issues-sort'));
    expect(lines(result)).toEqual([
      'plan.schema at /pages/issue-queue/views/0/sort: must be object | Write a PlanSort object here: it takes `field`, `direction`.',
    ]);
  });
});
