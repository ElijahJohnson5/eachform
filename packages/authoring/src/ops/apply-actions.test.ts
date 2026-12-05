import { describe, expect, it } from 'vitest';

import { apply, equipment, errors, issues, lines, roundTrip } from './test-support.ts';
import type { PlanOp } from './types.ts';

const at = { page: 'issue-status', view: 'resolve' } as const;

describe('action step operations', () => {
  it('addActionStep adds an action step before a stable step id', () => {
    const { forward } = roundTrip(issues, [
      { op: 'setPermissions', permissions: [...issues.permissions, 'inspections.write'] },
      {
        op: 'addActionStep',
        ...at,
        before: 'note',
        step: {
          id: 'inspect',
          action: 'jobs.recordInspection',
          input: {
            jobId: { field: 'jobId' },
            panelsSecured: { const: true },
            wiringChecked: { const: true },
            labelsApplied: { const: true },
          },
        },
      },
    ]);
    expect(lines(forward)).toEqual([
      "Now requests the permission “Record an installation inspection of a job the user works on (the job's checklist).”",
      '“Resolve with an internal note” now also runs “Record inspection”',
    ]);
  });

  it('a transition step reads in choice labels; steps are addressed by id', () => {
    const { forward } = roundTrip(issues, [
      { op: 'removeActionStep', ...at, step: 'resolve' },
      {
        op: 'addActionStep',
        ...at,
        before: 'note',
        step: { id: 'reopen', transition: { field: 'status', from: ['resolved'], to: 'open' } },
      },
    ]);
    expect(lines(forward)).toEqual([
      'Removed the change of Status from “Resolve with an internal note”',
      '“Resolve with an internal note” now also changes Status from “Resolved” to “Open”',
    ]);
  });

  it('bindStepInput binds and unbinds one input', () => {
    const { forward } = roundTrip(issues, [
      { op: 'setPermissions', permissions: [...issues.permissions, 'inspections.write'] },
      {
        op: 'addActionStep',
        ...at,
        step: {
          id: 'inspect',
          action: 'jobs.recordInspection',
          input: {
            jobId: { field: 'jobId' },
            panelsSecured: { const: true },
            wiringChecked: { const: true },
          },
        },
      },
      {
        op: 'bindStepInput',
        ...at,
        step: 'inspect',
        input: 'labelsApplied',
        binding: { const: true },
      },
    ]);
    expect(lines(forward)[2]).toBe(
      'Changed what the step “Record inspection” of “Resolve with an internal note” sends as Labels applied',
    );
    const unbind: PlanOp = {
      op: 'bindStepInput',
      ...at,
      step: 'note',
      input: 'text',
      binding: null,
    };
    expect(errors(apply(issues, [unbind])).length).toBeGreaterThan(0);
    expect(errors(apply(issues, [{ ...unbind, input: 'title' }]))).toEqual(['0 ops.missing.input']);
    expect(errors(apply(issues, [{ ...unbind, step: 'resolve' }]))).toEqual(['0 ops.step.kind']);
  });

  it('refuses steps on other views, repeated ids and removing the last step', () => {
    const step: PlanOp = {
      op: 'addActionStep',
      ...at,
      step: { id: 'note', action: 'jobs.addInternalNote', input: {} },
    };
    expect(errors(apply(issues, [step]))).toEqual(['0 ops.exists.step']);
    expect(errors(apply(issues, [{ ...step, view: 'status' }]))).toEqual(['0 ops.view.kind']);
    expect(errors(apply(issues, [{ op: 'removeActionStep', ...at, step: 'close' }]))).toEqual([
      '0 ops.missing.step',
    ]);
    expect(
      errors(
        apply(issues, [
          { op: 'removeActionStep', ...at, step: 'resolve' },
          { op: 'removeActionStep', ...at, step: 'note' },
        ]),
      ),
    ).toEqual(['1 ops.step.last']);
    expect(errors(apply(equipment, [{ op: 'removeActionStep', ...at, step: 'note' }]))).toEqual([
      '0 ops.missing.page',
    ]);
  });
});
