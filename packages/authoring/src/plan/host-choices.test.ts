// Host choices (ADR-0035, "Host choices"): a host resource's choice field reads by the labels its
// provider declares (`oneOf` of `const` with `title`), else in words, in every list and detail
// view that shows it; the M5 rehearsal's job list on Equipment is the case the owner saw.
import { describe, expect, it } from 'vitest';

import { hostChoiceFormat, hostChoices } from './host-choices.ts';
import { lowerPlan, pageTree } from './lower.ts';
import { check, host, isObject, m5Plan, page } from './test-m5-plan.ts';

const STATUS = {
  type: 'string',
  oneOf: [
    { const: 'scheduled', title: 'Scheduled' },
    { const: 'in_progress', title: 'In progress' },
    { const: 'completed', title: 'Completed' },
  ],
};

/** Every key-value row of `node` with label `label`. */
function rows(node: unknown, label: string): Record<string, unknown>[] {
  if (Array.isArray(node)) return node.flatMap((child) => rows(child, label));
  if (!isObject(node)) return [];
  const own =
    node['type'] === 'keyValue' && Array.isArray(node['items'])
      ? node['items'].filter((item) => isObject(item) && item['label'] === label)
      : [];
  return [...own.filter(isObject), ...Object.values(node).flatMap((child) => rows(child, label))];
}

/** The M5 plan lowered against the reference catalog, after `edit` changes the catalog. */
function equipmentTree(edit: (schemas: Record<string, unknown>) => void = () => undefined) {
  const { catalog, contract } = host();
  if (!isObject(catalog['schemas'])) throw new Error('no schemas');
  edit(catalog['schemas']);
  const result = check(m5Plan(catalog, contract), catalog, contract);
  if ('problems' in result) throw new Error(result.problems.map((d) => d.code).join(', '));
  return {
    tree: pageTree(page(result.plan, 'equipment'), result.plan, result.catalog),
    bundle: lowerPlan(result.plan, result.catalog),
  };
}

/** The jobs list's element schema in a catalog's schemas. */
function jobItem(schemas: Record<string, unknown>): Record<string, unknown> {
  const output = schemas['resource.jobs.list.output'];
  const items = isObject(output) && isObject(output['properties']) && output['properties']['items'];
  const item = isObject(items) && items['items'];
  if (!isObject(item) || !isObject(item['properties'])) throw new Error('no job item');
  return item['properties'];
}

describe('a host choice field', () => {
  it('lists its values in order with the provider’s titles', () => {
    expect(hostChoices(STATUS)).toEqual([
      { value: 'scheduled', title: 'Scheduled' },
      { value: 'in_progress', title: 'In progress' },
      { value: 'completed', title: 'Completed' },
    ]);
  });

  it('reads a plain enum, `anyOf`, a local `$ref` and an optional (null) branch', () => {
    expect(hostChoices({ enum: ['open', 'on_hold'] })).toEqual([
      { value: 'open' },
      { value: 'on_hold' },
    ]);
    const root = { $defs: { status: STATUS }, properties: { s: { $ref: '#/$defs/status' } } };
    expect(hostChoices(root.properties.s, root)?.map((c) => c.value)).toEqual([
      'scheduled',
      'in_progress',
      'completed',
    ]);
    expect(hostChoices({ anyOf: [{ const: 'low', title: 'Low' }, { type: 'null' }] })).toEqual([
      { value: 'low', title: 'Low' },
    ]);
  });

  it('is not one when any branch is free text, a number or a non-string value', () => {
    expect(hostChoices({ type: 'string', maxLength: 32 })).toBeUndefined();
    expect(hostChoices({ oneOf: [{ const: 'a' }, { type: 'string' }] })).toBeUndefined();
    expect(hostChoices({ enum: [1, 2] })).toBeUndefined();
    expect(hostChoices({ enum: [] })).toBeUndefined();
  });

  it('labels each value by its title, else in words; a title that is not one plain line is not used', () => {
    expect(
      hostChoiceFormat({
        oneOf: [
          { const: 'in_progress', title: 'On site' },
          { const: 'on_hold' },
          { const: 'waiting', title: 'Two\nlines' },
          { const: 'NEEDS_PARTS' },
        ],
      }),
    ).toEqual({
      kind: 'choice',
      labels: {
        in_progress: 'On site',
        on_hold: 'On hold',
        waiting: 'Waiting',
        NEEDS_PARTS: 'NEEDS_PARTS',
      },
    });
  });

  it('has no format past the tree’s bounds: more than 64 values, or a label that is not text', () => {
    const many = Array.from({ length: 65 }, (_, index) => `v${index}`);
    expect(hostChoiceFormat({ enum: many })).toBeUndefined();
    expect(hostChoiceFormat({ enum: ['ok', 'Tab\there'] })).toBeUndefined();
  });
});

describe('a host choice shown by a feature (the M5 job list on Equipment)', () => {
  it('reads by the provider’s labels: “In progress”, not in_progress', () => {
    const [status, ...others] = rows(equipmentTree().tree.root, 'Status');
    expect(others).toEqual([]);
    expect(status).toEqual({
      label: 'Status',
      value: { bind: 'item.status' },
      format: {
        kind: 'choice',
        labels: { scheduled: 'Scheduled', in_progress: 'In progress', completed: 'Completed' },
      },
    });
    // Free text keeps no format.
    expect(rows(equipmentTree().tree.root, 'Job')[0]).toEqual({
      label: 'Job',
      value: { bind: 'item.title' },
    });
  });

  it('reads in words when the host gives no labels (a plain enum)', () => {
    const { tree } = equipmentTree((schemas) => {
      jobItem(schemas)['status'] = { enum: ['scheduled', 'in_progress', 'completed'] };
    });
    expect(rows(tree.root, 'Status')[0]?.['format']).toEqual({
      kind: 'choice',
      labels: { scheduled: 'Scheduled', in_progress: 'In progress', completed: 'Completed' },
    });
  });

  it('has no format for a field the host declares as free text', () => {
    const { tree } = equipmentTree((schemas) => {
      jobItem(schemas)['status'] = { type: 'string', maxLength: 32 };
    });
    expect(rows(tree.root, 'Status')[0]).toEqual({
      label: 'Status',
      value: { bind: 'item.status' },
    });
  });

  it('lowers deterministically: same plan and catalog, same bytes', () => {
    expect(equipmentTree().bundle.files).toEqual(equipmentTree().bundle.files);
    expect(equipmentTree().bundle.manifestDigest).toBe(equipmentTree().bundle.manifestDigest);
  });
});
