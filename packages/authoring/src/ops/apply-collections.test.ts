import type { PlanCollection } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { entriesOf } from './access.ts';
import { apply, applied, equipment, errors, lines, roundTrip } from './test-support.ts';
import type { AddFieldOp, PlanOp } from './types.ts';

const assetTag: AddFieldOp = {
  op: 'addField',
  collection: 'equipment',
  field: 'assetTag',
  label: 'Asset tag',
  schema: { type: 'string', maxLength: 64 },
  showIn: [
    { page: 'job-equipment', view: 'items' },
    { page: 'job-equipment', view: 'add' },
    { page: 'equipment-edit', view: 'item' },
  ],
};

const { showIn: _showIn, ...bare } = assetTag;

describe('feature operations', () => {
  it('setFeatureInfo changes the description and version, and inverts', () => {
    const { forward } = roundTrip(equipment, [
      { op: 'setFeatureInfo', description: 'Equipment on jobs.', version: '1.1.0' },
    ]);
    expect(lines(forward)).toEqual([
      'Updated the feature description',
      'Marked the draft as version 1.1.0',
    ]);
    expect(errors(apply(equipment, [{ op: 'setFeatureInfo' }]))).toEqual(['0 ops.empty']);
  });

  it('setPermissions is checked against what the pages use', () => {
    const { forward } = roundTrip(equipment, [
      { op: 'setPermissions', permissions: ['jobs.read', 'jobs.notes.write'] },
    ]);
    expect(lines(forward)).toEqual([
      'Now requests the permission “Add an internal (staff-only) note to a job the user can see.”',
    ]);
    expect(errors(apply(equipment, [{ op: 'setPermissions', permissions: [] }]))).toContain(
      '0 plan.permission.missing',
    );
  });
});

describe('collection operations', () => {
  it('addField adds an optional field to a published collection and shows it', () => {
    const { forward } = roundTrip(equipment, [assetTag], equipment);
    expect(lines(forward)).toEqual([
      'Added field “Asset tag” (optional text) to Equipment, shown on Equipment on this job, Add equipment and Edit equipment',
    ]);
    const add = forward.plan.pages['job-equipment']?.views?.[1];
    expect(add === undefined ? undefined : entriesOf(add).at(-1)).toEqual({
      field: 'assetTag',
      label: 'Asset tag',
    });
  });

  it('addField refuses a required field on a published collection', () => {
    const required: PlanOp = { ...assetTag, required: true };
    expect(errors(apply(equipment, [required], equipment))).toEqual([
      '0 ops.storage.required_added',
    ]);
  });

  it('a required field of an unpublished collection must be on the create form', () => {
    expect(errors(apply(equipment, [{ ...bare, required: true }]))).toEqual([
      '0 plan.create.missing_required',
    ]);
    const { forward } = roundTrip(equipment, [{ ...assetTag, required: true }]);
    expect(lines(forward)[0]).toMatch(/^Added field “Asset tag” \(required text\) to Equipment/);
    expect(forward.plan.collections?.['equipment']?.record.required).toEqual([
      'jobId',
      'name',
      'serial',
      'status',
      'assetTag',
    ]);
  });

  it('addField refuses a field that exists and views that do not show the collection', () => {
    expect(errors(apply(equipment, [{ ...assetTag, field: 'serial' }]))).toEqual([
      '0 ops.exists.field',
    ]);
    const wrongView: PlanOp = { ...assetTag, showIn: [{ page: 'equipment', view: 'view' }] };
    expect(errors(apply(equipment, [wrongView]))).toEqual(['0 ops.view.other_collection']);
    expect(errors(apply(equipment, [{ ...assetTag, collection: 'tools' }]))).toEqual([
      '0 ops.missing.collection',
    ]);
  });

  it('removeField removes a field added in the draft and its view entries', () => {
    const draft = applied(equipment, [assetTag], equipment).plan;
    const { forward } = roundTrip(
      draft,
      [{ op: 'removeField', collection: 'equipment', field: 'assetTag' }],
      equipment,
    );
    expect(lines(forward)).toEqual(['Removed field “Asset tag” from Equipment']);
    expect(
      errors(
        apply(draft, [{ op: 'removeField', collection: 'equipment', field: 'notes' }], equipment),
      ),
    ).toEqual(['0 ops.storage.property_removed']);
  });

  it('setFieldLabel renames a field everywhere, or in one view, by its stable name', () => {
    const everywhere = roundTrip(equipment, [
      {
        op: 'setFieldLabel',
        collection: 'equipment',
        field: 'serial',
        label: 'Serial / asset tag',
      },
    ]);
    expect(lines(everywhere.forward)).toEqual([
      'Renamed “Serial” and “Serial number” to “Serial / asset tag”',
    ]);
    // The labels differed per view, so undo restores each view's own label.
    expect(everywhere.inverse.map((op) => op.op)).toEqual(Array(4).fill('setFieldLabel'));

    const one = roundTrip(equipment, [
      {
        op: 'setFieldLabel',
        collection: 'equipment',
        field: 'serial',
        label: 'Serial / asset tag',
        in: { page: 'job-equipment', view: 'items' },
      },
    ]);
    expect(lines(one.forward)).toEqual([
      'Renamed “Serial” to “Serial / asset tag” on Equipment on this job',
    ]);
  });

  it('operations after a rename still address the field by name', () => {
    const { forward } = roundTrip(equipment, [
      { op: 'setFieldLabel', collection: 'equipment', field: 'serial', label: 'Asset tag' },
      {
        op: 'setFieldLabel',
        collection: 'equipment',
        field: 'serial',
        label: 'Tag',
        in: { page: 'job-equipment', view: 'add' },
      },
      { op: 'setFieldRequired', collection: 'equipment', field: 'notes', required: true },
    ]);
    expect(lines(forward)).toEqual([
      'Renamed “Serial” and “Serial number” to “Asset tag”',
      'Renamed “Asset tag” to “Tag” on Add equipment',
      'Made “Notes” required on Equipment',
    ]);
  });

  it('setFieldLabel needs a field that is shown', () => {
    const draft = applied(equipment, [bare]).plan;
    expect(
      errors(
        apply(draft, [
          { op: 'setFieldLabel', collection: 'equipment', field: 'assetTag', label: 'Tag' },
        ]),
      ),
    ).toEqual(['0 ops.field.not_shown']);
    expect(
      errors(
        apply(equipment, [
          { op: 'setFieldLabel', collection: 'equipment', field: 'colour', label: 'Tag' },
        ]),
      ),
    ).toEqual(['0 ops.missing.field']);
  });

  it('setFieldRequired changes only fields the published revision does not have', () => {
    const optional: PlanOp = {
      op: 'setFieldRequired',
      collection: 'equipment',
      field: 'name',
      required: false,
    };
    const required: PlanOp = {
      op: 'setFieldRequired',
      collection: 'equipment',
      field: 'notes',
      required: true,
    };
    expect(errors(apply(equipment, [optional], equipment))).toEqual([
      '0 ops.storage.required_removed',
    ]);
    expect(errors(apply(equipment, [required], equipment))).toEqual([
      '0 ops.storage.required_added',
    ]);
    const { forward } = roundTrip(equipment, [optional, required]);
    expect(lines(forward)).toEqual([
      'Made “Name” optional on Equipment',
      'Made “Notes” required on Equipment',
    ]);
    // A field added in the draft may go either way.
    const draft = applied(equipment, [assetTag], equipment).plan;
    roundTrip(draft, [
      { op: 'setFieldRequired', collection: 'equipment', field: 'assetTag', required: true },
    ]);
  });

  it('addEnumValue adds a choice and its form labels, also to a published field', () => {
    const op: PlanOp = {
      op: 'addEnumValue',
      collection: 'equipment',
      field: 'status',
      value: 'awaiting_parts',
      label: 'Awaiting parts',
      before: 'out_of_service',
    };
    // Widening a published choice field is additive (ADR-0035): saved records stay valid.
    const published = apply(equipment, [op], equipment);
    expect(errors(published)).toEqual([]);
    expect(published.ok).toBe(true);
    const { forward } = roundTrip(equipment, [op]);
    expect(lines(forward)).toEqual(['Added the choice “Awaiting parts” to “Status” on Equipment']);
    const schema = forward.plan.collections?.['equipment']?.record.properties['status'];
    expect(schema).toMatchObject({
      enum: ['ok', 'needs_attention', 'awaiting_parts', 'out_of_service'],
    });
    const edit = forward.plan.pages['equipment-edit']?.views?.[0];
    const form = edit === undefined ? undefined : entriesOf(edit)[2];
    expect(form).toMatchObject({ options: { awaiting_parts: 'Awaiting parts' } });
    expect(errors(apply(equipment, [{ ...op, value: 'ok' }]))).toEqual(['0 ops.exists.choice']);
    expect(errors(apply(equipment, [{ ...op, before: 'lost' }]))).toEqual(['0 ops.missing.choice']);
    expect(errors(apply(equipment, [{ ...op, field: 'name' }]))).toEqual([
      '0 ops.field.not_choice',
    ]);
  });

  it('removeEnumValue removes a choice and its labels, and undo puts both back', () => {
    const { forward } = roundTrip(equipment, [
      { op: 'removeEnumValue', collection: 'equipment', field: 'status', value: 'ok' },
    ]);
    expect(lines(forward)).toEqual(['Removed the choice “OK” from “Status” on Equipment']);
    // The list of equipment needing attention filters on that choice: the checker refuses.
    const remove: PlanOp = {
      op: 'removeEnumValue',
      collection: 'equipment',
      field: 'status',
      value: 'needs_attention',
    };
    expect(errors(apply(equipment, [remove]))).toEqual(['0 plan.binding.type_mismatch']);
  });

  it('removeEnumValue keeps published choices and removes choices added in this draft', () => {
    const remove: PlanOp = {
      op: 'removeEnumValue',
      collection: 'equipment',
      field: 'status',
      value: 'ok',
    };
    const refused = apply(equipment, [remove], equipment);
    expect(errors(refused)).toEqual(['0 ops.storage.property_changed']);
    expect(refused.problems[0]?.message).toContain('records may hold this choice');
    const add: PlanOp = {
      op: 'addEnumValue',
      collection: 'equipment',
      field: 'status',
      value: 'awaiting_parts',
    };
    const added = apply(equipment, [add], equipment);
    expect(added.ok).toBe(true);
    const removed = apply(added.plan, [{ ...remove, value: 'awaiting_parts' }], equipment);
    expect(errors(removed)).toEqual([]);
    expect(removed.plan.collections?.['equipment']?.record.properties['status']).toMatchObject({
      enum: ['ok', 'needs_attention', 'out_of_service'],
    });
  });

  it('setIndexes keeps published indexes and indexes only new fields', () => {
    expect(
      errors(
        apply(
          equipment,
          [{ op: 'setIndexes', collection: 'equipment', indexes: ['jobId', 'status', 'serial'] }],
          equipment,
        ),
      ),
    ).toEqual(['0 ops.storage.index_on_existing_field']);
    expect(
      errors(
        apply(
          equipment,
          [{ op: 'setIndexes', collection: 'equipment', indexes: ['jobId'] }],
          equipment,
        ),
      ),
    ).toEqual(['0 ops.storage.index_removed']);
    const { forward } = roundTrip(
      equipment,
      [
        assetTag,
        { op: 'setIndexes', collection: 'equipment', indexes: ['jobId', 'status', 'assetTag'] },
      ],
      equipment,
    );
    expect(lines(forward)[1]).toBe('Lists of Equipment can now be filtered by Asset tag');
  });

  it('addCollection and removeCollection; a published collection stays', () => {
    const inspections: PlanCollection = {
      access: 'job-anchored',
      anchor: { field: 'jobId', entity: 'job' },
      record: {
        type: 'object',
        additionalProperties: false,
        required: ['jobId', 'passed'],
        properties: {
          jobId: { type: 'string', minLength: 1, maxLength: 128 },
          passed: { type: 'boolean' },
          notes: { type: 'string', maxLength: 500 },
        },
      },
      indexes: ['jobId'],
      maxRecordBytes: 2048,
      maxRecordsPerTenant: 10000,
    };
    const { forward } = roundTrip(
      equipment,
      [{ op: 'addCollection', collection: 'inspections', definition: inspections }],
      equipment,
    );
    expect(lines(forward)).toEqual([
      'Added the record type “Inspections” with fields Job id, Passed and Notes',
    ]);
    expect(forward.problems.map((problem) => problem.code)).toEqual(['plan.collection.unused']);
    roundTrip(forward.plan, [{ op: 'removeCollection', collection: 'inspections' }], equipment);
    expect(
      errors(apply(equipment, [{ op: 'removeCollection', collection: 'equipment' }], equipment)),
    ).toEqual(['0 ops.storage.collection_removed']);
    expect(
      errors(
        apply(equipment, [
          { op: 'addCollection', collection: 'equipment', definition: inspections },
        ]),
      ),
    ).toEqual(['0 ops.exists.collection']);
  });
});
