/**
 * Lowering of field kinds (ADR-0035): the control of a kinded record field in a form, and the
 * `format` of a displayed one. Only kinded fields get a `format`, so plans without kinds lower to
 * the same bytes as before. A reference reads its entities through the page's reference source
 * (`references.ts`), registered on the page by `reference`.
 */

import type { PlanBinding, PlanCollection } from '@eachform/protocol';

import { bindingKind } from './binding.ts';
import type { Control } from './controls.ts';
import { referenceOptions } from './references.ts';
import type { ReferenceSource } from './references.ts';

/** Registers and returns the source a page reads `entity` references through. */
export type ReferenceLookup = (entity: string) => ReferenceSource;

type KindControl = Extract<
  Control,
  { readonly kind: 'date' | 'dateTime' | 'textArea' | 'money' | 'reference' }
>;

function lookup(reference: ReferenceLookup | undefined, entity: string): ReferenceSource {
  if (!reference) throw new Error('a reference needs the catalog (check the plan first)');
  return reference(entity);
}

/** The form node of a kinded control: `base` is its name and label, `value` its initial value. */
export function kindControlNode(
  control: KindControl,
  base: { readonly name: string; readonly label: string },
  value: object,
  reference: ReferenceLookup | undefined,
): unknown {
  switch (control.kind) {
    case 'date':
      return { type: 'dateInput', ...base, ...value };
    case 'dateTime':
      return { type: 'dateTimeInput', ...base, ...value };
    case 'textArea':
      return { type: 'textArea', ...base, maxLength: control.maxLength, ...value };
    case 'money':
      return {
        type: 'moneyInput',
        ...base,
        currency: control.currency,
        ...(control.min === undefined ? {} : { min: control.min }),
        ...(control.max === undefined ? {} : { max: control.max }),
        ...value,
      };
    default: // 'reference'
      return {
        type: 'referenceSelect',
        ...base,
        entity: control.entity,
        options: referenceOptions(lookup(reference, control.entity)),
        ...value,
      };
  }
}

/**
 * The `format` of a shown choice whose entry labels its values, or `undefined` without labels:
 * plans without `options` lower as before, so their digests stay the same.
 */
export function choiceFormat(
  options: Readonly<Record<string, string | undefined>> | undefined,
): unknown {
  if (options === undefined || Object.keys(options).length === 0) return undefined;
  return { kind: 'choice', labels: options };
}

/** The `format` of a displayed record field with a kind, if `binding` is one. */
export function displayFormat(
  binding: PlanBinding,
  properties: PlanCollection['record']['properties'],
  reference: ReferenceLookup | undefined,
): unknown {
  const bound = bindingKind(binding);
  if (bound.kind !== 'field') return undefined;
  const property = Object.hasOwn(properties, bound.path) ? properties[bound.path] : undefined;
  if (property === undefined || !('kind' in property) || property.kind === undefined) {
    return undefined;
  }
  switch (property.kind) {
    case 'money':
      return { kind: 'money', currency: property.type === 'integer' ? property.currency : '' };
    case 'reference': {
      const entity = property.type === 'string' ? (property.entity ?? '') : '';
      return { kind: 'reference', entity, options: referenceOptions(lookup(reference, entity)) };
    }
    default:
      return { kind: property.kind };
  }
}
