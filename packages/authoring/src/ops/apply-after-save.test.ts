// setAfterSave (ADR-0039): where an edit or create form goes after it saved, said in the
// changelog, undone exactly, refused on views that save nothing and checked against the plan.
import { describe, expect, it } from 'vitest';

import { apply, applied, equipment, errors, lines, roundTrip } from './test-support.ts';
import type { PlanOp } from './types.ts';

// The reference equipment plan's create form `add` on `job-equipment`, and its edit page.
const page = 'job-equipment';
const view = 'add';

describe('setAfterSave', () => {
  it('returns to a named page with a message, and undoes it', () => {
    const op: PlanOp = {
      op: 'setAfterSave',
      page,
      view,
      afterSave: { page: 'equipment', message: 'Added {name}' },
    };
    const { forward, inverse } = roundTrip(equipment, [op]);
    expect(lines(forward)).toEqual([
      'After saving, “Add equipment” returns to Equipment and says “Added {name}”',
    ]);
    expect(inverse).toEqual([{ ...op, afterSave: null }]);
    expect(forward.plan.pages[page]?.views?.[1]).toMatchObject({
      afterSave: { page: 'equipment', message: 'Added {name}' },
    });
  });

  it('stays on the form, and goes back to the default', () => {
    const stay: PlanOp = { op: 'setAfterSave', page, view, afterSave: false };
    const stayed = applied(equipment, [stay]);
    expect(lines(stayed)).toEqual(['After saving, “Add equipment” stays on the form']);
    const back = applied(stayed.plan, [{ ...stay, afterSave: null }]);
    expect(lines(back)).toEqual([
      'After saving, “Add equipment” returns to the page it was opened from',
    ]);
    expect(back.plan.pages[page]?.views?.[1]).not.toHaveProperty('afterSave');
  });

  it('refuses a view that saves nothing', () => {
    const result = apply(equipment, [
      { op: 'setAfterSave', page, view: 'items', afterSave: false },
    ]);
    expect(errors(result)).toEqual(['0 ops.view.kind']);
  });

  it('refuses a message naming a field the form does not ask for, as the checker does', () => {
    const result = apply(equipment, [
      {
        op: 'setAfterSave',
        page,
        view,
        afterSave: { page: 'equipment', message: 'Added {owner}' },
      },
    ]);
    expect(errors(result)).toContain('0 plan.after_save.message_field');
  });

  it('refuses the default return on a page opened from more than one page', () => {
    // job-equipment is opened from Equipment and from the edit page: it has no parent.
    const result = apply(equipment, [
      { op: 'setAfterSave', page, view, afterSave: { message: 'Added {name}' } },
    ]);
    expect(errors(result)).toContain('0 plan.after_save.no_parent');
  });
});
