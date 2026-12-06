/**
 * Form controls derived from record field schemas (`feature-storage` subset), shared by the plan
 * checker (`plan.field.not_editable`) and the lowering, so both agree on what a view can edit.
 *
 * - `string` with `enum`: a select over the enum values (each 1-64 characters, a UI tree option)
 * - `string`: a single-line text input of at most 500 characters (fewer if the schema says so)
 * - `integer`, `number` without `enum`: a number input bounded by `minimum`/`maximum`
 * - `boolean`: a checkbox
 * - field kinds (ADR-0035): `date` a date input, `dateTime` a date and time input, `longText` a
 *   text area (at most 2000 characters unless the schema says otherwise, up to 10000), `money`
 *   an amount input in the field's currency with the schema's bounds, `reference` a choice among
 *   the entities a host resource lists (`references.ts`)
 * - anything else (`const`, numeric `enum`, `array`, `object`): not editable
 *
 * A host action input (no kinds) may also be a string choice declared as `oneOf` (or `anyOf`) of
 * `const`, labelled by `title` (ADR-0035, "Host choices"): a select like an `enum`.
 */

import { hostChoices } from './host-choices.ts';

/** The values of a host input's `oneOf`/`anyOf` choice (not `enum`), if it is one. */
function hostChoiceValues(property: Readonly<Record<string, unknown>>): string[] | undefined {
  if (!Array.isArray(property['oneOf']) && !Array.isArray(property['anyOf'])) return undefined;
  return hostChoices(property)?.map((choice) => choice.value);
}

/** `string` for a host input's untyped `oneOf`/`anyOf` choice. */
function hostChoiceType(property: Readonly<Record<string, unknown>>): string | undefined {
  return hostChoiceValues(property) === undefined ? undefined : 'string';
}

/** Most characters a text input accepts (`ui-tree` `maxLength`). */
export const MAX_TEXT_INPUT = 500;

/** Characters a long text field takes without its own `maxLength`, and the most it may take. */
export const DEFAULT_LONG_TEXT = 2000;
export const MAX_LONG_TEXT = 10_000;

export type Control =
  | { readonly kind: 'select'; readonly values: readonly string[] }
  | { readonly kind: 'text'; readonly maxLength: number }
  | { readonly kind: 'number'; readonly min?: number; readonly max?: number }
  | { readonly kind: 'checkbox' }
  | { readonly kind: 'date' }
  | { readonly kind: 'dateTime' }
  | { readonly kind: 'textArea'; readonly maxLength: number }
  | {
      readonly kind: 'money';
      readonly currency: string;
      readonly min?: number;
      readonly max?: number;
    }
  | { readonly kind: 'reference'; readonly entity: string };

/** The field kind of a record property (ADR-0035), if it has one. */
export function fieldKind(property: unknown): string | undefined {
  if (!isObject(property)) return undefined;
  const kind = property['kind'];
  return typeof kind === 'string' ? kind : undefined;
}

/** The control of a kinded property; `undefined` for a property without a kind. */
function kindControl(property: Readonly<Record<string, unknown>>): Control | undefined {
  switch (property['kind']) {
    case 'date':
      return { kind: 'date' };
    case 'dateTime':
      return { kind: 'dateTime' };
    case 'longText': {
      const max = property['maxLength'];
      return {
        kind: 'textArea',
        maxLength:
          typeof max === 'number' ? Math.min(Math.max(max, 1), MAX_LONG_TEXT) : DEFAULT_LONG_TEXT,
      };
    }
    case 'money': {
      const min = property['minimum'];
      const max = property['maximum'];
      return {
        kind: 'money',
        currency: String(property['currency']),
        ...(typeof min === 'number' && Number.isSafeInteger(min) ? { min } : {}),
        ...(typeof max === 'number' && Number.isSafeInteger(max) ? { max } : {}),
      };
    }
    case 'reference':
      return { kind: 'reference', entity: String(property['entity']) };
    default:
      return undefined;
  }
}

const OPTION_INVALID =
  // oxlint-disable-next-line no-control-regex -- the `message` rules exclude control characters
  /[\u0000-\u001F\u007F-\u009F\u200B\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E01EF}]/u;

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function codePoints(value: string): number {
  return Array.from(value).length;
}

/** The control for a record property's schema, or why it cannot be edited in a view. */
export function controlFor(
  property: unknown,
  /** Whether `kind` (ADR-0035) applies: record fields, not host action inputs. */
  kinds = true,
): Control | { readonly problem: string } {
  if (!isObject(property)) return { problem: 'it is not declared by the record schema' };
  if (Object.hasOwn(property, 'const')) return { problem: 'it has a fixed value (`const`)' };
  const kinded = kinds ? kindControl(property) : undefined;
  if (kinded !== undefined) return kinded;
  const type = kinds ? property['type'] : (property['type'] ?? hostChoiceType(property));
  // A host input may declare its choices as `oneOf` of `const` with titles (host-choices.ts).
  const values = property['enum'] ?? (kinds ? undefined : hostChoiceValues(property));
  switch (type) {
    case 'string': {
      if (Array.isArray(values)) {
        const options = values.filter((v): v is string => typeof v === 'string');
        const valid = options.every(
          (v) => codePoints(v) >= 1 && codePoints(v) <= 64 && !OPTION_INVALID.test(v),
        );
        if (!valid || options.length !== values.length || options.length > 32) {
          return {
            problem: 'its enum values cannot be select options (1-32 values, 1-64 characters)',
          };
        }
        return { kind: 'select', values: options };
      }
      const max = property['maxLength'];
      const min = property['minLength'];
      if (typeof min === 'number' && min > MAX_TEXT_INPUT) {
        return { problem: `it needs more than ${MAX_TEXT_INPUT} characters` };
      }
      return {
        kind: 'text',
        maxLength:
          typeof max === 'number' ? Math.min(Math.max(max, 1), MAX_TEXT_INPUT) : MAX_TEXT_INPUT,
      };
    }
    case 'integer':
    case 'number': {
      if (Array.isArray(values)) return { problem: 'a numeric enum has no control' };
      const min = property['minimum'];
      const max = property['maximum'];
      return {
        kind: 'number',
        ...(typeof min === 'number' ? { min } : {}),
        ...(typeof max === 'number' ? { max } : {}),
      };
    }
    case 'boolean':
      return { kind: 'checkbox' };
    default:
      return { problem: `a ${String(type)} field has no control` };
  }
}
