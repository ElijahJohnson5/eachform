/**
 * Form controls derived from record field schemas (`feature-storage` subset), shared by the plan
 * checker (`plan.field.not_editable`) and the lowering, so both agree on what a view can edit.
 *
 * - `string` with `enum`: a select over the enum values (each 1-64 characters, a UI tree option)
 * - `string`: a single-line text input of at most 500 characters (fewer if the schema says so)
 * - `integer`, `number` without `enum`: a number input bounded by `minimum`/`maximum`
 * - `boolean`: a checkbox
 * - anything else (`const`, numeric `enum`, `array`, `object`): not editable
 */

/** Most characters a text input accepts (`ui-tree` `maxLength`). */
export const MAX_TEXT_INPUT = 500;

export type Control =
  | { readonly kind: 'select'; readonly values: readonly string[] }
  | { readonly kind: 'text'; readonly maxLength: number }
  | { readonly kind: 'number'; readonly min?: number; readonly max?: number }
  | { readonly kind: 'checkbox' };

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
export function controlFor(property: unknown): Control | { readonly problem: string } {
  if (!isObject(property)) return { problem: 'it is not declared by the record schema' };
  if (Object.hasOwn(property, 'const')) return { problem: 'it has a fixed value (`const`)' };
  const type = property['type'];
  const values = property['enum'];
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
