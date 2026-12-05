import { describe, expect, it } from 'vitest';

import type { Plan } from './check-test-support.ts';
import { checkStorage, notes, pageOf, viewOf } from './check-test-support.ts';

const schema = (edit: (plan: Plan) => void) =>
  checkStorage(edit).diagnostics.map((d) => ({
    code: d.code,
    pointer: d.pointer,
    message: d.message,
    alternative: d.alternative,
  }));

describe('checkPlan schema diagnostics', () => {
  it('reports every schema problem once, each at its own pointer', () => {
    const result = schema((plan) => {
      Object.assign(pageOf(plan, 'open-notes'), { navigation: { label: 'Open notes' } });
      Object.assign(pageOf(plan, 'job-marks'), {
        navigation: { label: 'Marks', order: 2, placement: 'main' },
      });
      Object.assign(notes(plan).record.properties, { state: { enum: ['open', 'closed'] } });
    });
    expect(result).toEqual([
      {
        code: 'plan.schema',
        pointer: '/pages/open-notes/navigation',
        message: "must have required property 'order'",
        alternative: 'Add `order`: NavigationEntry takes `label`, `order`.',
      },
      {
        code: 'plan.schema',
        pointer: '/pages/job-marks/navigation/placement',
        message: "must NOT have additional property 'placement'",
        alternative: 'Remove `placement`: NavigationEntry takes `label`, `order`.',
      },
      {
        code: 'plan.schema',
        pointer: '/collections/notes/record/properties/state',
        message: "must have required property 'type'",
        alternative:
          'Add `type`: StringField takes `type`, `title`, `description`, `enum`, `const`, `minLength`, `maxLength`, `kind`, `entity`.',
      },
    ]);
  });

  it('explains a collection view by the collection view, a resource view by the resource view', () => {
    const collection = schema((plan) => {
      Object.assign(viewOf(plan, 'open-notes', 0), { orderBy: 'priority' });
    });
    expect(collection).toEqual([
      expect.objectContaining({
        pointer: '/pages/open-notes/view/orderBy',
        message: "must NOT have additional property 'orderBy'",
      }),
    ]);
    expect(collection[0]?.alternative).toMatch(/^Remove `orderBy`: CollectionView takes .*`set`/);
    expect(collection[0]?.message).not.toContain('source');
    const create = schema((plan) => {
      Object.assign(viewOf(plan, 'job-notes', 1), { kind: 'form' });
    });
    expect(create).toEqual([
      {
        code: 'plan.schema',
        pointer: '/pages/job-notes/views/1/kind',
        message: 'must be one of "list", "detail", "edit", "create", "action"',
        alternative: 'Use one of: "list", "detail", "edit", "create", "action".',
      },
    ]);
  });

  it('merges alternatives that fail for one reason, and keeps the stable code', () => {
    const literal = schema((plan) => {
      Object.assign(viewOf(plan, 'open-notes', 0), {
        where: { state: { const: ['open', 'closed'] } },
      });
    });
    expect(literal).toEqual([
      {
        code: 'plan.schema',
        pointer: '/pages/open-notes/view/where/state/const',
        message: 'must be string, number, boolean or null',
        alternative: 'Write a string, number, boolean or null value here.',
      },
    ]);
    const page = schema((plan) => {
      delete pageOf(plan, 'open-notes').view;
    });
    expect(page).toEqual([
      {
        code: 'plan.schema',
        pointer: '/pages/open-notes',
        message: "must have one of 'view', 'views'",
        alternative: 'Give it exactly one of `view`, `views`.',
      },
    ]);
  });
});
