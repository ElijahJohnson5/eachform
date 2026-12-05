import { describe, expect, it } from 'vitest';

import { applied, apply, equipment, errors, lines, roundTrip } from './test-support.ts';
import type { AddFieldOp, PlanOp } from './types.ts';

// --- Field kinds and list order (ADR-0035) -------------------------------------------------------

const shown = [
  { page: 'job-equipment', view: 'items' },
  { page: 'job-equipment', view: 'add' },
] as const;

const field = (name: string, label: string, schema: AddFieldOp['schema']): AddFieldOp => ({
  op: 'addField',
  collection: 'equipment',
  field: name,
  label,
  schema,
  showIn: [...shown],
});

const dueDate = field('dueDate', 'Due date', { type: 'string', kind: 'date' });
const estimate = field('estimate', 'Estimate', {
  type: 'integer',
  kind: 'money',
  currency: 'USD',
  minimum: 0,
});
const assignee = field('assignee', 'Assignee', {
  type: 'string',
  kind: 'reference',
  entity: 'user',
});
const priority = field('priority', 'Priority', { type: 'string', enum: ['low', 'normal', 'high'] });
const visitAt = field('visitAt', 'Visit', { type: 'string', kind: 'dateTime' });
const details = field('details', 'Details', { type: 'string', kind: 'longText' });

describe('field kinds in plan operations', () => {
  it('adds each kind to a published collection, in plain words, and undoes it', () => {
    const { forward } = roundTrip(
      equipment,
      [dueDate, estimate, assignee, priority, visitAt, details],
      equipment,
    );
    const where = 'shown on Equipment on this job and Add equipment';
    expect(lines(forward)).toEqual([
      `Added field “Due date” (optional date) to Equipment, ${where}`,
      `Added field “Estimate” (optional amount in USD) to Equipment, ${where}`,
      `Added field “Assignee” (optional person) to Equipment, ${where}`,
      `Added field “Priority” (optional choice) to Equipment, ${where}`,
      `Added field “Visit” (optional date and time) to Equipment, ${where}`,
      `Added field “Details” (optional long text) to Equipment, ${where}`,
    ]);
  });

  it('refuses a reference to an entity the host lists no names of, and a currency out of form', () => {
    const team = { ...assignee, schema: { ...assignee.schema, entity: 'team' } };
    expect(errors(apply(equipment, [team]))).toEqual(['0 plan.reference.unresolvable']);
    const lower = { ...estimate, schema: { ...estimate.schema, currency: 'usd' } };
    expect(errors(apply(equipment, [lower]))).toEqual(['0 plan.schema']);
  });

  it('sorts a list, describes the order in words, and undoes it', () => {
    const sort: PlanOp = {
      op: 'setViewFilter',
      page: 'job-equipment',
      view: 'items',
      where: { jobId: { context: 'jobId' } },
      sort: { field: 'dueDate', direction: 'desc' },
    };
    const { forward, inverse } = roundTrip(equipment, [dueDate, sort]);
    // The filter comes back unchanged: only the order is a change.
    expect(lines(forward).slice(1)).toEqual([
      'Equipment on this job now sorts by “Due date”, latest first',
    ]);
    const narrowed: PlanOp = { ...sort, where: { ...sort.where, status: { const: 'ok' } } };
    expect(lines(apply(equipment, [dueDate, narrowed])).slice(1)).toEqual([
      'Equipment on this job now lists only records where Job is the current job and Status is “OK”',
      'Equipment on this job now sorts by “Due date”, latest first',
    ]);
    expect(inverse[0]).toMatchObject({ op: 'setViewFilter', sort: null });
    const byName: PlanOp = { ...sort, sort: { field: 'name' } };
    expect(lines(apply(equipment, [byName])).at(-1)).toBe(
      'Equipment on this job now sorts by “Name”, A to Z',
    );
    const cleared = apply(equipment, [byName, { ...sort, sort: null }]);
    expect(lines(cleared).at(-1)).toBe('Equipment on this job now lists the newest records last');
    const bad: PlanOp = { ...sort, sort: { field: 'nothing' } };
    expect(errors(apply(equipment, [bad]))).toEqual(['0 plan.sort.field']);
  });

  it('labels a new choice field where it shows, and a new choice in words or as given', () => {
    const urgent: PlanOp = {
      op: 'addEnumValue',
      collection: 'equipment',
      field: 'priority',
      value: 'urgent',
    };
    const asGiven: PlanOp = { ...urgent, value: 'asap', label: 'ASAP!' };
    const views = applied(equipment, [priority, urgent, asGiven]).plan.pages[
      'job-equipment'
    ]?.views?.map((view) => ('fields' in view ? view.fields : []));
    const labels = { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent', asap: 'ASAP!' };
    expect(views?.[0]?.at(-1)).toEqual({
      label: 'Priority',
      value: { field: 'priority' },
      options: labels,
    });
    expect(views?.[1]?.at(-1)).toEqual({
      field: 'priority',
      label: 'Priority',
      options: labels,
    });
  });
});
