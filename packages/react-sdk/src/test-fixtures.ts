/** Shared fixtures for this package's tests (not exported from the package entry). */

// `then` is the wire name of a `when` node's branch (draft §3); these objects are never awaited.
/* oxlint-disable unicorn/no-thenable */

export const DIAGNOSTIC_ID = '0123456789abcdef0123456789abcdef';

/** The draft §3 example tree, verbatim. */
export function exampleTree(): Record<string, unknown> {
  return {
    protocol: 1,
    data: {
      job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } },
    },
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

/** A tree whose root is `root`. */
export function treeWith(root: unknown): Record<string, unknown> {
  return { protocol: 1, root };
}

/** A panel as the same-origin route returns it (draft §4). */
export function panel(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    feature: 'installation-compliance',
    panelId: 'inspection-panel',
    diagnosticId: DIAGNOSTIC_ID,
    tree: exampleTree(),
    data: { job: { valueCents: 750000, status: 'in_progress' } },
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
