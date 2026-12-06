// The controls of lowered edit and create forms (`lower.ts`): one control per edited field, from
// the field's schema (`controls.ts`), and with conditions and computed values the form's children
// from `expression-lower.ts`.

import type { CollectionView, EditField, PlanCollection } from '@eachform/protocol';

import { controlFor } from './controls.ts';
import { formBinder, formChildren, formUsesExpressions } from './expression-lower.ts';
import { kindControlNode } from './kind-lower.ts';
import type { ReferenceSource } from './references.ts';

type ViewField = CollectionView['fields'][number];
const isEdit = (field: ViewField): field is EditField => Object.hasOwn(field, 'field');

/** The form control nodes for `fields` of `collection` (initial values from `valuePrefix`). */
function controls(
  fields: readonly EditField[],
  collection: PlanCollection,
  valuePrefix: string | undefined,
  reference: ((entity: string) => ReferenceSource) | undefined,
): unknown[] {
  return fields.map((field) => {
    const control = controlFor(collection.record.properties[field.field]);
    if ('problem' in control) {
      throw new Error(`field ${field.field} cannot be edited (check the plan first)`);
    }
    const value =
      valuePrefix === undefined ? {} : { value: { bind: `${valuePrefix}.${field.field}` } };
    const base = { name: field.field, label: field.label };
    switch (control.kind) {
      case 'select':
        return {
          type: 'select',
          ...base,
          options: control.values.map((option) => ({
            value: option,
            label: field.options?.[option] ?? option,
          })),
          ...value,
        };
      case 'text':
        return {
          type: 'input',
          inputType: 'text',
          ...base,
          maxLength: control.maxLength,
          ...value,
        };
      case 'number':
        return {
          type: 'input',
          inputType: 'number',
          ...base,
          ...(control.min === undefined ? {} : { min: control.min }),
          ...(control.max === undefined ? {} : { max: control.max }),
          ...value,
        };
      case 'date':
      case 'dateTime':
      case 'textArea':
      case 'money':
      case 'reference':
        return kindControlNode(control, base, value, reference);
      default:
        return { type: 'checkbox', ...base, ...value };
    }
  });
}

/** A form's children: its controls, or with conditions and computed values `formChildren`. */
export function formNodes(
  view: CollectionView,
  collection: PlanCollection,
  valuePrefix: string | undefined,
  reference: ((entity: string) => ReferenceSource) | undefined,
  key: string,
): unknown[] {
  if (!formUsesExpressions(view.fields)) {
    return controls(view.fields.filter(isEdit), collection, valuePrefix, reference);
  }
  return formChildren(
    view.fields,
    (field) => controls([field], collection, valuePrefix, reference)[0],
    formBinder(key),
    collection.record.properties,
  );
}
