/**
 * Choice fields of a host's own schemas (an output field of a resource, an input of an action)
 * and how they read (ADR-0035, "Host choices"). The provider labels its values in standard JSON
 * Schema: `oneOf` (or `anyOf`) branches of `const` with a `title`
 * (`{ "const": "in_progress", "title": "In progress" }`). A plain `enum`, or a branch without a
 * usable title, reads in words (`in_progress` → "In progress"), as Studio words a feature's own
 * unlabelled choices. Lowering writes these labels into the tree (`choice` format, select
 * options), so every renderer shows the same words and the same plan lowers to the same bytes.
 */

import type { CapabilityCatalog, ResourceView } from '@eachform/protocol';

import { columnWords } from './lower-board.ts';
import { itemsOf, schemaAt } from './schema-types.ts';

/** One value of a host choice field and the provider's title for it, if it gave one. */
export interface HostChoice {
  readonly value: string;
  readonly title?: string;
}

/** Most values a `choice` format labels (the ui-tree's bound). */
const MAX_LABELS = 64;
/** Longest value a `choice` format labels (the ui-tree's bound), in code points. */
const MAX_VALUE = 500;
/** Longest label (a protocol `message`), in code points. */
const MAX_LABEL = 500;

// What a protocol `message` may not contain: control characters, line and paragraph separators,
// bidi controls and invisible format characters (protocol/README.md, "JSON profile").
const NOT_A_MESSAGE =
  // oxlint-disable-next-line no-control-regex -- control characters are what it finds
  /[\u0000-\u001F\u007F-\u009F\u200B\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E01EF}]/u;

type Schema = Readonly<Record<string, unknown>>;

const isSchema = (value: unknown): value is Schema =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const codePoints = (text: string): number => Array.from(text).length;

/** A provider title that can be shown as it is: one plain line of at most 500 characters. */
function usableTitle(title: unknown): string | undefined {
  if (typeof title !== 'string') return undefined;
  const trimmed = title.trim();
  if (trimmed === '' || codePoints(trimmed) > MAX_LABEL || NOT_A_MESSAGE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

/** Follows a local `$ref` (`#/$defs/x`) against `root`. */
function deref(schema: unknown, root: unknown, depth = 0): Schema | undefined {
  if (!isSchema(schema)) return undefined;
  const ref = schema['$ref'];
  if (typeof ref !== 'string') return schema;
  if (depth > 16 || !ref.startsWith('#/')) return undefined;
  let target: unknown = root;
  for (const segment of ref.slice(2).split('/')) {
    target = isSchema(target)
      ? target[segment.replaceAll('~1', '/').replaceAll('~0', '~')]
      : undefined;
  }
  return deref(target, root, depth + 1);
}

/**
 * The values of a string choice field, in the order the schema declares them, with the
 * provider's titles; `undefined` when `schema` is not one (free text, numbers, a mixed union).
 * A `null` branch (an optional choice) is skipped.
 */
export function hostChoices(schema: unknown, root: unknown = schema): HostChoice[] | undefined {
  const resolved = deref(schema, root);
  if (!resolved) return undefined;
  const out: HostChoice[] = [];
  const add = (value: unknown, title?: unknown): boolean => {
    if (typeof value !== 'string' || value === '') return false;
    if (out.some((choice) => choice.value === value)) return true;
    const usable = usableTitle(title);
    out.push(usable === undefined ? { value } : { value, title: usable });
    return true;
  };
  const read = (branch: Schema, depth: number): boolean => {
    if (depth > 4) return false;
    const union = branch['oneOf'] ?? branch['anyOf'];
    if (Array.isArray(union)) {
      return union.every((part) => {
        const inner = deref(part, root);
        return inner !== undefined && read(inner, depth + 1);
      });
    }
    if (Object.hasOwn(branch, 'const')) {
      return branch['const'] === null || add(branch['const'], branch['title']);
    }
    const values = branch['enum'];
    if (Array.isArray(values)) return values.every((value) => value === null || add(value));
    return branch['type'] === 'null';
  };
  if (!read(resolved, 0) || out.length === 0) return undefined;
  return out;
}

/** How one value of a host choice reads: the provider's title, else in words. */
export function hostChoiceLabel(choice: HostChoice): string {
  return choice.title ?? columnWords(choice.value);
}

/**
 * The `choice` format of a shown host field whose schema is a string choice, labelled by the
 * provider (else in words), or `undefined` for any other field, or one too large for the
 * format (more than 64 values, or a value longer than 500 characters): that reads as stored.
 */
export function hostChoiceFormat(schema: unknown, root: unknown = schema): unknown {
  const choices = hostChoices(schema, root);
  if (choices === undefined || choices.length > MAX_LABELS) return undefined;
  if (choices.some((choice) => codePoints(choice.value) > MAX_VALUE)) return undefined;
  const labels = choices.map((choice) => [choice.value, hostChoiceLabel(choice)] as const);
  // A value in words is the value itself when it has capitals: it must still be a message.
  if (labels.some(([, label]) => usableTitle(label) !== label)) return undefined;
  return { kind: 'choice', labels: Object.fromEntries(labels) };
}

/**
 * The `format` of each shown output field of resource view `view` (by dotted path within a list
 * element or the detail output), from the catalog's output schema: a host choice's labels, or
 * nothing. `undefined` without a catalog (a tree lowered without one has no host formats).
 */
export function resourceFormats(
  view: ResourceView,
  catalog: CapabilityCatalog | undefined,
): ((path: string) => unknown) | undefined {
  const key = catalog?.capabilities[`resource:${view.source.resource}`]?.schemas['output'];
  const output: unknown = key === undefined ? undefined : catalog?.schemas[key];
  if (output === undefined) return undefined;
  let shown: unknown = output;
  if (view.kind === 'list') {
    const array = schemaAt(output, view.items ?? '');
    shown = array ? itemsOf(array, output) : undefined;
  }
  if (shown === undefined) return undefined;
  return (path) => {
    const target = schemaAt(shown, path, output);
    return target === undefined ? undefined : hostChoiceFormat(target, output);
  };
}
