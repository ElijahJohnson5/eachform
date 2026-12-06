// Where a form goes after a save (ADR-0039): the target page's route context, evaluated like a
// link's, and the message shown there, with each `{field}` replaced by what the form sent for
// that field (a select's option label rather than its value).

import type { FormDone } from '@eachform/protocol';
import { messageFields } from '@eachform/protocol/pages';

import { evaluate } from './expressions.ts';
import type { Scope } from './expressions.ts';
import type { LinkContext } from './page-routes.tsx';
import type { FieldNode, JsonObject } from './protocol.ts';

/** The target's route context: only scalar values, like a link's. */
export function doneContext(done: FormDone, scope: Scope): LinkContext {
  const out: Record<string, string | number | boolean> = {};
  for (const [name, expression] of Object.entries(done.context ?? {})) {
    if (expression === undefined) continue;
    const value = evaluate(expression, scope);
    if (typeof value === 'string' || typeof value === 'boolean') out[name] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[name] = value;
  }
  return out;
}

/** What the form sent for `field`, as a person reads it. */
function shown(field: FieldNode | undefined, value: unknown): string {
  if (field?.type === 'select') {
    const option = field.options.find((item) => item.value === value);
    if (option) return option.label;
  }
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/**
 * The message with its `{field}`s filled in from the values sent. A field sent empty leaves its
 * placeholder out (and the spaces around it collapse); a message left with no words is
 * `undefined`, so the caller says its default.
 */
export function doneMessage(
  message: string,
  fields: readonly FieldNode[],
  values: JsonObject,
): string | undefined {
  let out = message;
  for (const name of messageFields(message)) {
    const field = fields.find((candidate) => candidate.name === name);
    const value = Object.hasOwn(values, name) ? values[name] : undefined;
    out = out.replace(`{${name}}`, () => shown(field, value));
  }
  const tidy = out.replaceAll(/\s+/g, ' ').trim();
  return /[\p{L}\p{N}]/u.test(tidy) ? tidy.slice(0, 200) : undefined;
}
