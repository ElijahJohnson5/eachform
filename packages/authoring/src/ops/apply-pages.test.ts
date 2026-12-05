import type { PlanView } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { linksOf } from './access.ts';
import {
  apply,
  applied,
  equipment,
  errors,
  lines,
  outOfService,
  roundTrip,
  scheduledRaw,
} from './test-support.ts';
import type { AddLinkOp, PlanOp } from './types.ts';

const outOfServiceList: PlanView = {
  id: 'outofservice',
  kind: 'list',
  title: 'Out of service',
  collection: 'equipment',
  where: { status: { const: 'out_of_service' } },
  fields: [{ label: 'Name', value: { field: 'name' } }],
};

describe('page operations', () => {
  it('addPage adds a normalized page; an existing id is refused', () => {
    const { forward } = roundTrip(
      equipment,
      [{ op: 'addPage', page: 'equipment-out-of-service', definition: outOfService }],
      equipment,
    );
    expect(lines(forward)).toEqual([
      'Added the page “Out-of-service equipment”, in the navigation as “Out-of-service equipment”, for Supervisor',
    ]);
    const page = forward.plan.pages['equipment-out-of-service'];
    expect(page?.view).toBeUndefined();
    expect(page?.views?.[0]?.id).toBe('view');
    expect(
      errors(apply(equipment, [{ op: 'addPage', page: 'equipment', definition: outOfService }])),
    ).toEqual(['0 ops.exists.page']);
  });

  it('removePage removes the page and the links to it; undo puts them back in place', () => {
    const { forward } = roundTrip(equipment, [{ op: 'removePage', page: 'equipment-edit' }]);
    expect(lines(forward)).toEqual(['Removed the page “Edit equipment” and the links to it']);
    const first = forward.plan.pages['job-equipment']?.views?.[0];
    expect(first && 'links' in first ? first.links : undefined).toBeUndefined();
    expect(errors(apply(equipment, [{ op: 'removePage', page: 'nowhere' }]))).toEqual([
      '0 ops.missing.page',
    ]);
  });

  it('setPageTitle, setAudience and setNavigation', () => {
    const { forward } = roundTrip(equipment, [
      { op: 'setPageTitle', page: 'equipment', title: 'Jobs with equipment' },
      { op: 'setAudience', page: 'equipment', roles: ['supervisor'] },
      { op: 'setAudience', page: 'job-equipment', roles: null },
      { op: 'setNavigation', page: 'equipment', navigation: { label: 'All equipment', order: 20 } },
      { op: 'setNavigation', page: 'equipment-attention', navigation: null },
    ]);
    expect(lines(forward)).toEqual([
      'Renamed the page “Equipment” to “Jobs with equipment”',
      'Made “Jobs with equipment” available to Supervisor',
      'Made “Job equipment” available to everyone the app allows',
      'Renamed the navigation link “Equipment” to “All equipment”',
      'Removed “Equipment needing attention” from the navigation',
    ]);
    const moved = applied(equipment, [
      { op: 'setNavigation', page: 'equipment', navigation: { label: 'Equipment', order: 5 } },
    ]);
    expect(lines(moved)).toEqual(['Moved “Equipment” in the navigation']);
  });

  it('the checker refuses an undeclared role and navigation to a page that needs context', () => {
    expect(
      errors(apply(equipment, [{ op: 'setAudience', page: 'equipment', roles: ['foreman'] }])),
    ).toEqual(['0 plan.audience.unknown_role']);
    expect(
      errors(
        apply(equipment, [
          { op: 'setNavigation', page: 'job-equipment', navigation: { label: 'Job', order: 1 } },
        ]),
      ),
    ).toEqual(['0 plan.navigation.requires_context']);
  });

  it('works on a plan with single views and returns it normalized', () => {
    const result = applied(scheduledRaw, [
      { op: 'setPageTitle', page: 'scheduled-jobs', title: 'Upcoming jobs' },
    ]);
    expect(result.plan.pages['scheduled-jobs']?.views?.[0]?.id).toBe('view');
    roundTrip(scheduledRaw, [
      { op: 'setPageTitle', page: 'scheduled-jobs', title: 'Upcoming jobs' },
    ]);
  });
});

describe('view operations', () => {
  it('addView inserts before a stable view id; removeView keeps at least one view', () => {
    const { forward } = roundTrip(equipment, [
      { op: 'addView', page: 'equipment-attention', view: outOfServiceList, before: 'view' },
    ]);
    expect(lines(forward)).toEqual([
      'Added the section “Out of service” to Equipment needing attention',
    ]);
    expect(forward.plan.pages['equipment-attention']?.views?.map((view) => view.id)).toEqual([
      'outofservice',
      'view',
    ]);
    const { id: _id, ...noId } = outOfServiceList;
    expect(
      errors(apply(equipment, [{ op: 'addView', page: 'equipment-attention', view: noId }])),
    ).toEqual(['0 ops.view.id']);
    expect(
      errors(
        apply(equipment, [
          { op: 'addView', page: 'equipment-attention', view: { ...outOfServiceList, id: 'view' } },
        ]),
      ),
    ).toEqual(['0 ops.exists.view']);
    expect(
      errors(
        apply(equipment, [
          { op: 'addView', page: 'equipment-attention', view: outOfServiceList, before: 'main' },
        ]),
      ),
    ).toEqual(['0 ops.missing.view']);

    const removed = roundTrip(equipment, [
      { op: 'removeView', page: 'job-equipment', view: 'add' },
    ]);
    expect(lines(removed.forward)).toEqual([
      'Removed the section “Add equipment” from Job equipment',
    ]);
    expect(
      errors(apply(equipment, [{ op: 'removeView', page: 'equipment', view: 'view' }])),
    ).toEqual(['0 ops.view.last']);
  });

  it('setViewFields shows, hides, renames, badges and reorders', () => {
    const { forward } = roundTrip(equipment, [
      {
        op: 'setViewFields',
        page: 'equipment-attention',
        view: 'view',
        fields: [
          { label: 'Serial / asset tag', value: { field: 'serial' }, display: 'badge' },
          { label: 'Name', value: { field: 'name' } },
          { label: 'Status', value: { field: 'status' } },
          { label: 'Job', value: { field: 'jobId' } },
        ],
      },
    ]);
    expect(lines(forward)).toEqual([
      'Renamed “Serial” to “Serial / asset tag” on Equipment needing attention',
      'Showed “Serial / asset tag” as a badge on Equipment needing attention',
      'Showed “Status” on Equipment needing attention',
      'Hid “Notes” on Equipment needing attention',
      'Reordered the fields on Equipment needing attention',
    ]);
  });

  it('setViewFields entries the view kind does not take are the checker’s', () => {
    const op: PlanOp = {
      op: 'setViewFields',
      page: 'equipment-attention',
      view: 'view',
      fields: [{ field: 'name', label: 'Name' }],
    };
    expect(errors(apply(equipment, [op]))).toEqual(['0 plan.field.kind']);
  });

  it('setViewFilter sets which records a list shows', () => {
    const { forward } = roundTrip(equipment, [
      {
        op: 'setViewFilter',
        page: 'equipment-attention',
        view: 'view',
        where: { status: { const: 'out_of_service' } },
        limit: 20,
      },
      { op: 'setViewFilter', page: 'job-equipment', view: 'items', where: null },
    ]);
    expect(lines(forward)).toEqual([
      'Equipment needing attention now lists only records where Status is “Out of service”, at most 20',
      'Equipment on this job now lists all records',
    ]);
    const context = applied(equipment, [
      {
        op: 'setViewFilter',
        page: 'job-equipment',
        view: 'items',
        where: { jobId: { context: 'jobId' }, status: { const: 'needs_attention' } },
      },
    ]);
    expect(lines(context)).toEqual([
      'Equipment on this job now lists only records where Job is the current job and Status is “Needs attention”',
    ]);
    expect(
      errors(
        apply(equipment, [
          {
            op: 'setViewFilter',
            page: 'equipment-attention',
            view: 'view',
            where: { serial: { const: 'x' } },
          },
        ]),
      ),
    ).toEqual(['0 plan.query.not_indexed']);
    expect(
      errors(
        apply(equipment, [{ op: 'setViewFilter', page: 'equipment', view: 'view', where: null }]),
      ),
    ).toEqual(['0 ops.view.kind']);
  });

  it('addLink and removeLink address links by the page they open', () => {
    const add: AddLinkOp = {
      op: 'addLink',
      page: 'equipment-attention',
      view: 'view',
      link: {
        label: 'Job equipment',
        page: 'job-equipment',
        context: { jobId: { field: 'jobId' } },
      },
      before: 'equipment-edit',
    };
    const { forward } = roundTrip(equipment, [add]);
    expect(lines(forward)).toEqual([
      'Added the link “Job equipment” on Equipment needing attention',
    ]);
    expect(
      linksOf(
        forward.plan.pages['equipment-attention']?.views?.[0] ?? {
          kind: 'summary',
          collection: 'x',
        },
      ).map((link) => link.page),
    ).toEqual(['job-equipment', 'equipment-edit']);
    expect(errors(apply(forward.plan, [add]))).toEqual(['0 ops.exists.link']);
    expect(errors(apply(equipment, [{ ...add, link: { label: 'X', page: 'gone' } }]))).toEqual([
      '0 ops.missing.page',
    ]);
    const removed = roundTrip(forward.plan, [
      { op: 'removeLink', page: 'equipment-attention', view: 'view', to: 'equipment-edit' },
    ]);
    expect(lines(removed.forward)).toEqual([
      'Removed the link “Edit” from Equipment needing attention',
    ]);
    expect(
      errors(
        apply(equipment, [
          { op: 'removeLink', page: 'equipment-attention', view: 'view', to: 'equipment' },
        ]),
      ),
    ).toEqual(['0 ops.missing.link']);
  });
});
