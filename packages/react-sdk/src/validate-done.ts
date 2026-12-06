// A form's `done` (ADR-0039): the page a save returns to, its route context (like a link's, never
// reading the form) and the message shown there, whose `{field}`s name fields of the form.

import type { FormDone } from '@eachform/protocol';
import { messageFields } from '@eachform/protocol/pages';

import { INPUT_FIELD_PATTERN, LIMITS, PAGE_SLUG_PATTERN } from './protocol.ts';
import type { Expression } from './protocol.ts';
import { expression } from './validate-expressions.ts';
import type { NodeContext, TreeScope } from './validate-expressions.ts';
import {
  Invalid,
  boundedMap,
  keys,
  messageString,
  object,
  patterned,
} from './validate-primitives.ts';

/** Most characters of a `done` message. */
const MAX_DONE_MESSAGE = 200;

export function formDone(
  value: unknown,
  path: string,
  scope: TreeScope,
  ctx: NodeContext,
  fields: ReadonlySet<string>,
): FormDone {
  const raw = object(value, path, 'done');
  keys(raw, path, ['page'], ['context', 'message']);
  const page = patterned(raw['page'], `${path}/page`, PAGE_SLUG_PATTERN, LIMITS.maxSlugLength);
  let context: Record<string, Expression> | undefined;
  if (raw['context'] !== undefined) {
    const at = `${path}/context`;
    const entries = boundedMap(
      raw['context'],
      at,
      'context',
      LIMITS.maxLinkContext,
      INPUT_FIELD_PATTERN,
    );
    context = {};
    for (const [field, item] of Object.entries(entries)) {
      context[field] = expression(item, `${at}/${field}`, scope, { ...ctx, form: null }, 'none');
    }
  }
  let message: string | undefined;
  if (raw['message'] !== undefined) {
    message = messageString(raw['message'], `${path}/message`);
    if (message.length > MAX_DONE_MESSAGE) {
      throw new Invalid('bad_string', `${path}/message`, `at most ${MAX_DONE_MESSAGE} characters`);
    }
    const unknown = messageFields(message).find((field) => !fields.has(field));
    if (unknown !== undefined) {
      throw new Invalid('bad_scope', `${path}/message`, `{${unknown}} names no field of this form`);
    }
  }
  return {
    page,
    ...(context === undefined ? {} : { context }),
    ...(message === undefined ? {} : { message }),
  };
}
