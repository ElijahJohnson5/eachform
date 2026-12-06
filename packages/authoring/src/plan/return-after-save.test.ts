// Return after save and writable anchors (ADR-0039) in the lowering and the checker, on the M5
// rehearsal's equipment checkouts: the create and edit pages opened from Equipment return there
// and say what they saved; the jobs list offers "Check out equipment" only on jobs the host
// lets records be written about. Plans without either lower exactly as before.

// `then` is the wire name of a `when` node's branch; these objects are never awaited.
/* oxlint-disable unicorn/no-thenable */

import { describe, expect, it } from 'vitest';

import { lowerPlan, pageTree } from './lower.ts';
import { check, checked, host, isObject, m5Plan, page, viewOf } from './test-m5-plan.ts';

const WRITABLE = {
  field: 'status',
  not: ['completed'],
  description: 'Records about a job can be added while the job is not completed.',
};

/** The reference catalog with the job-anchored class's writable anchor set (or removed). */
function catalogWith(writable: unknown): {
  catalog: Record<string, unknown>;
  contract: unknown;
} {
  const { catalog, contract } = host();
  const storage = catalog['storage'];
  const surfaces = isObject(storage) ? storage['surfaces'] : undefined;
  const surface = isObject(surfaces) ? surfaces['custom.page'] : undefined;
  const classes = isObject(surface) ? surface['accessClasses'] : undefined;
  const access = isObject(classes) ? classes['job-anchored'] : undefined;
  if (!isObject(access)) throw new Error('no job-anchored class');
  if (writable === undefined) delete access['writable'];
  else access['writable'] = writable;
  return { catalog, contract };
}

/** The tree's nodes of `type`, depth first. */
function nodes(value: unknown, type: string, out: Record<string, unknown>[] = []): unknown[] {
  if (Array.isArray(value)) for (const item of value) nodes(item, type, out);
  else if (isObject(value)) {
    if (value['type'] === type) out.push(value);
    for (const child of Object.values(value)) nodes(child, type, out);
  }
  return out;
}

/** The checked plan with a list of jobs on the checkout page too, its form's `afterSave` set. */
function withJobsList(afterSave?: unknown): ReturnType<typeof checked> {
  return checked((pages) => {
    const checkout = pages['equipment-checkout'];
    if (!isObject(checkout) || !Array.isArray(checkout['views'])) throw new Error('no views');
    const [form] = checkout['views'];
    if (isObject(form) && afterSave !== undefined) form['afterSave'] = afterSave;
    checkout['views'] = [
      ...checkout['views'],
      {
        id: 'jobs',
        kind: 'list',
        source: { resource: 'jobs.list', input: {} },
        items: 'items',
        fields: [{ label: 'Job', value: { field: 'title' } }],
      },
    ];
  });
}

describe('return after save', () => {
  it('returns a child page form to its parent and says what it added', () => {
    const { plan, catalog } = checked();
    const [form] = nodes(pageTree(page(plan, 'equipment-checkout'), plan, catalog), 'form');
    expect(form).toMatchObject({ done: { page: 'equipment', message: 'Added {equipment}' } });
    // Equipment reads no route context, so the way back carries none.
    expect(isObject(form) && isObject(form['done']) && 'context' in form['done']).toBe(false);
  });

  it('says an edit without a text field saved the changes', () => {
    const { plan, catalog } = checked();
    const [form] = nodes(pageTree(page(plan, 'checkout-status'), plan, catalog), 'form');
    expect(form).toMatchObject({ done: { page: 'equipment', message: 'Changes saved' } });
  });

  it('uses the plan’s message, or stays on the form with afterSave false', () => {
    const { plan, catalog } = checked((pages) => {
      const checkout = pages['equipment-checkout'];
      const status = pages['checkout-status'];
      if (!isObject(checkout) || !isObject(status)) throw new Error('pages');
      const [create] = Array.isArray(checkout['views']) ? checkout['views'] : [];
      const [edit] = Array.isArray(status['views']) ? status['views'] : [];
      if (!isObject(create) || !isObject(edit)) throw new Error('views');
      create['afterSave'] = { message: 'Checked out {equipment} to {borrower}' };
      edit['afterSave'] = false;
    });
    const [create] = nodes(pageTree(page(plan, 'equipment-checkout'), plan, catalog), 'form');
    expect(create).toMatchObject({
      done: { page: 'equipment', message: 'Checked out {equipment} to {borrower}' },
    });
    const [edit] = nodes(pageTree(page(plan, 'checkout-status'), plan, catalog), 'form');
    expect(isObject(edit) && 'done' in edit).toBe(false);
  });

  it('stays on a child page that also lists records, unless the plan asks to return', () => {
    const stays = withJobsList();
    const [form] = nodes(
      pageTree(page(stays.plan, 'equipment-checkout'), stays.plan, stays.catalog),
      'form',
    );
    expect(isObject(form) && 'done' in form).toBe(false);
    const named = withJobsList({ message: 'Checked out {equipment}' });
    const [returning] = nodes(
      pageTree(page(named.plan, 'equipment-checkout'), named.plan, named.catalog),
      'form',
    );
    expect(returning).toMatchObject({
      done: { page: 'equipment', message: 'Checked out {equipment}' },
    });
  });

  it('carries the route context the page it returns to reads', () => {
    const { catalog, contract } = host();
    const plan = m5Plan(catalog, contract);
    // The status page returns to the checkout page, which reads the job id.
    viewOf(plan, 'checkout-status')['afterSave'] = { page: 'equipment-checkout' };
    const result = check(plan, catalog, contract);
    if ('problems' in result) throw new Error(result.problems.map((d) => d.code).join());
    const tree = pageTree(page(result.plan, 'checkout-status'), result.plan, result.catalog);
    const [form] = nodes(tree, 'form');
    expect(form).toMatchObject({
      done: { page: 'equipment-checkout', context: { jobId: { bind: 'slot.jobId' } } },
    });
  });

  it.each([
    ['a page that is not there', { page: 'nowhere' }, 'plan.after_save.page'],
    ['the page itself', { page: 'equipment-checkout' }, 'plan.after_save.page'],
    [
      'a field the form does not ask for',
      { message: 'Added {serial}' },
      'plan.after_save.message_field',
    ],
  ])('refuses returning to %s', (_name, afterSave, code) => {
    const { catalog, contract } = host();
    const plan = m5Plan(catalog, contract);
    viewOf(plan, 'equipment-checkout')['afterSave'] = afterSave;
    const result = check(plan, catalog, contract);
    expect('problems' in result && result.problems.map((d) => d.code)).toContain(code);
  });

  it('refuses the default return on a page without a parent', () => {
    const { catalog, contract } = host();
    const plan = m5Plan(catalog, contract);
    const base = viewOf(plan, 'checkout-status');
    // The board links to the status page; without that link it has no parent.
    delete viewOf(plan, 'equipment')['links'];
    base['afterSave'] = { message: 'Saved' };
    const result = check(plan, catalog, contract);
    const codes = 'problems' in result ? result.problems.map((d) => d.code) : [];
    expect(codes).toContain('plan.after_save.no_parent');
  });
});

describe('writable anchors', () => {
  it('hides the jobs list’s checkout link on jobs the host refuses records about', () => {
    const { catalog, contract } = catalogWith(WRITABLE);
    const result = check(m5Plan(catalog, contract), catalog, contract);
    if ('problems' in result) throw new Error(result.problems.map((d) => d.code).join());
    const tree = pageTree(page(result.plan, 'equipment'), result.plan, result.catalog);
    const when = nodes(tree, 'when').find(
      (node) => isObject(node) && isObject(node['then']) && node['then']['type'] === 'link',
    );
    expect(when).toEqual({
      type: 'when',
      test: { ne: [{ bind: 'item.status' }, 'completed'] },
      then: {
        type: 'link',
        label: 'Check out equipment',
        page: 'equipment-checkout',
        context: { jobId: { bind: 'item.id' } },
      },
    });
    // The board's link opens a record's own page (not anchored through the row): unchanged.
    expect(nodes(tree, 'when')).toHaveLength(1);
  });

  it('tests every refused value', () => {
    const { catalog, contract } = catalogWith({ ...WRITABLE, not: ['completed', 'cancelled'] });
    const result = check(m5Plan(catalog, contract), catalog, contract);
    if ('problems' in result) throw new Error(result.problems.map((d) => d.code).join());
    const [when] = nodes(
      pageTree(page(result.plan, 'equipment'), result.plan, result.catalog),
      'when',
    );
    expect(isObject(when) && when['test']).toEqual({
      all: [
        { ne: [{ bind: 'item.status' }, 'completed'] },
        { ne: [{ bind: 'item.status' }, 'cancelled'] },
      ],
    });
  });

  it('changes nothing without the host’s metadata', () => {
    const { catalog, contract } = catalogWith(undefined);
    const result = check(m5Plan(catalog, contract), catalog, contract);
    if ('problems' in result) throw new Error(result.problems.map((d) => d.code).join());
    const tree = pageTree(page(result.plan, 'equipment'), result.plan, result.catalog);
    expect(nodes(tree, 'when')).toEqual([]);
  });

  it('lowers deterministically: same plan and catalog, same bytes', () => {
    const { catalog, contract } = catalogWith(WRITABLE);
    const first = check(m5Plan(catalog, contract), catalog, contract);
    const second = check(m5Plan(catalog, contract), catalog, contract);
    if ('problems' in first || 'problems' in second) throw new Error('plan has errors');
    expect(lowerPlan(second.plan, second.catalog).files).toEqual(
      lowerPlan(first.plan, first.catalog).files,
    );
  });
});
