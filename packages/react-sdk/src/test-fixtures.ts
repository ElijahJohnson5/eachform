/** Shared fixtures for this package's tests (not exported from the package entry). */

// `then` is the wire name of a `when` node's branch; these objects are never awaited.
/* oxlint-disable unicorn/no-thenable */

export const DIAGNOSTIC_ID = '0123456789abcdef0123456789abcdef';

/** A resource call template for data key `job` (`jobs.get` with the slot's `jobId`). */
export const JOB_REQUEST: Record<string, unknown> = {
  resource: 'jobs.get',
  input: { jobId: { bind: 'slot.jobId' } },
};

/** `data` declaring `keys`, each a `jobs.get` call. */
export function declare(...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map((key) => [key, JOB_REQUEST]));
}

/** The reference tree (`protocol/fixtures/valid/ui-tree/installation-compliance.json`). */
export function exampleTree(): Record<string, unknown> {
  return {
    protocol: 1,
    data: declare('job'),
    root: {
      type: 'stack',
      children: [
        { type: 'text', value: 'Installation compliance', tone: 'strong' },
        {
          type: 'when',
          test: { gt: [{ bind: 'data.job.valueCents' }, 500000] },
          then: {
            type: 'alert',
            tone: 'warning',
            body: 'Over $5,000: photos, checklist and supervisor approval required',
          },
        },
        {
          type: 'keyValue',
          items: [{ label: 'Status', value: { bind: 'data.job.status' } }],
        },
      ],
    },
  };
}

/** A tree whose root is `root`, declaring `data` (default: no data keys). */
export function treeWith(
  root: unknown,
  data: Record<string, unknown> = {},
): Record<string, unknown> {
  return { protocol: 1, data, root };
}

/** The `job` resource output the example panel carries. */
export const JOB_OUTPUT: Record<string, unknown> = { valueCents: 750000, status: 'in_progress' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A panel as the same-origin route returns it (`slot-response`). Unless overridden, `data` has
 * one output per key the tree declares: {@link JOB_OUTPUT} for `job`, `{}` for any other key.
 */
export function panel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const tree = Object.hasOwn(overrides, 'tree') ? overrides['tree'] : exampleTree();
  const declared = isRecord(tree) && isRecord(tree['data']) ? Object.keys(tree['data']) : [];
  const data = Object.fromEntries(declared.map((key) => [key, key === 'job' ? JOB_OUTPUT : {}]));
  return {
    feature: 'installation-compliance',
    panelId: 'inspection-panel',
    diagnosticId: DIAGNOSTIC_ID,
    tree,
    data,
    ...overrides,
  };
}

/** `depth` nested stacks with a text leaf. */
export function nestedStacks(depth: number): unknown {
  let current: unknown = { type: 'text', value: 'leaf' };
  for (let i = 1; i < depth; i += 1) current = { type: 'stack', children: [current] };
  return current;
}

/** `depth` nested `not` conditions around a `truthy`. */
export function nestedConditions(depth: number): unknown {
  let current: unknown = { truthy: true };
  for (let i = 1; i < depth; i += 1) current = { not: current };
  return current;
}

/** A `when` node. */
export function whenNode(
  test: unknown,
  then: unknown,
  otherwise?: unknown,
): Record<string, unknown> {
  return otherwise === undefined
    ? { type: 'when', test, then }
    : { type: 'when', test, then, else: otherwise };
}

/** A tree root of exactly `count` nodes: stacks of at most 50 children holding `text` leaves. */
export function manyNodes(count: number): unknown {
  const groups: unknown[] = [];
  let remaining = count - 1;
  while (remaining > 0) {
    const leaves = Math.min(49, remaining - 1);
    groups.push({
      type: 'stack',
      children: Array.from({ length: leaves }, () => ({ type: 'text', value: 'x' })),
    });
    remaining -= leaves + 1;
  }
  return { type: 'stack', children: groups };
}

// --- Phase 2 nodes and records ------------------------------------------------------------------

/**
 * A `feature-record` for job `job_1`: system fields plus `body`. Test shorthand: `fields` may
 * carry `version` (default 3) and `id` next to the body fields; everything else is the body.
 */
export function asRecord(fields: Record<string, unknown>): Record<string, unknown> {
  const { id = 'job_1', version = 3, ...body } = fields;
  return {
    id,
    version,
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-02T10:30:00.000Z',
    updatedBy: 'user_tech_1',
    body,
  };
}

/** A `record` data source for `inspections`, keyed by the slot's `jobId`. */
export const INSPECTION_SOURCE: Record<string, unknown> = {
  record: { collection: 'inspections', id: { bind: 'slot.jobId' } },
};

/** A checkbox bound to `data.inspection.body.<name>`. */
export function checkboxNode(name: string, label: string): Record<string, unknown> {
  return { type: 'checkbox', name, label, value: { bind: `data.inspection.body.${name}` } };
}

/** A form `inspection` saving the `inspections` record of the slot's job. */
export function formNode(
  children: unknown[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'form',
    id: 'inspection',
    submit: { saveRecord: { collection: 'inspections', id: { bind: 'slot.jobId' } } },
    children,
    ...extra,
  };
}

/** A button `approve` triggering `jobs.approve` for the slot's job. */
export function buttonNode(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'button',
    id: 'approve',
    label: 'Approve',
    action: 'jobs.approve',
    input: { jobId: { bind: 'slot.jobId' } },
    ...extra,
  };
}

/** The inspection checklist tree: two checkboxes bound to the `inspection` record. */
export function inspectionTree(extraChildren: unknown[] = []): Record<string, unknown> {
  return treeWith(
    formNode(
      [
        checkboxNode('photos', 'Photos uploaded'),
        checkboxNode('wiring', 'Wiring checked'),
        ...extraChildren,
      ],
      { submitLabel: 'Save checklist' },
    ),
    { inspection: INSPECTION_SOURCE },
  );
}

/**
 * The inspection panel with the record bound (`null`: no record yet). `record` is the
 * {@link asRecord} shorthand.
 */
export function inspectionPanel(
  record: Record<string, unknown> | null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return panel({
    tree: inspectionTree(),
    data: { inspection: record === null ? null : asRecord(record) },
    ...overrides,
  });
}
