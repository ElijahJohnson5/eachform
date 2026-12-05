/**
 * The tools of an authoring turn (experience plan §8.3, ADR-0029): what a model may call, as
 * provider-neutral definitions. Every call's input is untrusted and checked by the loop
 * (`tool-loop.ts`, `tool-run.ts`): the schemas here tell the model what to send, they enforce
 * nothing.
 */

import type { ToolDefinition } from './adapter.ts';
import { planOpsSchema } from './ops/schema.ts';
import { MAX_BATCH_OPS } from './ops/types.ts';

export const TOOL_NAMES = [
  'catalog_search',
  'catalog_describe',
  'plan_read',
  'plan_apply',
  'ask',
  'finish',
  'unsupported',
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** Tools that end the turn. */
export const ENDING_TOOLS: ReadonlySet<string> = new Set(['ask', 'finish', 'unsupported']);

const option = {
  type: 'object',
  additionalProperties: false,
  required: ['value', 'label'],
  properties: {
    value: {
      type: 'string',
      description: 'A short lower-case identifier (a role name for a role).',
    },
    label: {
      type: 'string',
      description: 'What the administrator reads (at most 120 characters).',
    },
  },
} as const;

let definitions: readonly ToolDefinition[] | undefined;

/** The tool definitions (computed once: the batch schema is large and stable, so cacheable). */
export function toolDefinitions(): readonly ToolDefinition[] {
  definitions ??= build();
  return definitions;
}

function build(): readonly ToolDefinition[] {
  const batch = planOpsSchema().schema;
  const defs = batch['$defs'];
  return [
    {
      name: 'catalog_search',
      description:
        'Find what a plan may use: host resources, actions, page surfaces, navigation, record storage (access classes, field types, limits) and declared roles. Returns matching ids with one line each. Search before using something you have not described.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: { query: { type: 'string', description: 'Words to look for.' } },
      },
    },
    {
      name: 'catalog_describe',
      description:
        'Everything about one id from catalog_search: its description, input and output schemas, permissions, relationships and the roles the app declares for it.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: { id: { type: 'string', description: 'An id catalog_search returned.' } },
      },
    },
    {
      name: 'plan_read',
      description:
        'The current draft plan as JSON (FeaturePlanV1), or the part at a JSON Pointer such as /pages/<page id> or /collections/<name>. The draft includes every batch you applied in this turn.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: {
            type: 'string',
            description: 'A JSON Pointer into the plan; omit for all of it.',
          },
        },
      },
    },
    {
      name: 'plan_apply',
      description: `Apply a batch of 1 to ${MAX_BATCH_OPS} plan operations to the draft, atomically. Operations address stable ids (page ids, view ids, collection and field names), never labels or positions. If any operation does not apply or the result fails the plan checks, nothing changes and you get the problems, each naming the operation: fix them and apply again. On success you get the changes in the administrator's words and an outline of the draft. The administrator sees each applied batch as it happens.`,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['ops', 'reason'],
        properties: {
          ops: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_BATCH_OPS,
            items: { $ref: '#/$defs/planOp' },
          },
          reason: { type: 'string', description: 'Why, in a few words (for the record).' },
        },
        ...(defs === undefined ? {} : { $defs: defs }),
      },
    },
    {
      name: 'ask',
      description:
        'End the turn with one focused question when the answer changes what you build. Questions about who a page is for (about "role") offer declared roles only; about "role" or "value" offers 2 to 8 options. Batches applied in this turn are discarded.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['question', 'about', 'options'],
        properties: {
          question: { type: 'string', description: 'At most 1200 characters, plain text.' },
          about: { type: 'string', enum: ['role', 'value', 'other'] },
          options: { type: 'array', maxItems: 8, items: option },
        },
      },
    },
    {
      name: 'finish',
      description:
        'End the turn after applying the change: a plain-language summary of what the draft now does and who can use it, and notes (assumptions you made, parts of the request you left out and why). Only after at least one batch applied.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary', 'notes'],
        properties: {
          summary: { type: 'string', description: 'At most 1200 characters, plain text.' },
          notes: {
            type: 'array',
            maxItems: 8,
            items: { type: 'string', description: 'At most 300 characters.' },
          },
        },
      },
    },
    {
      name: 'unsupported',
      description:
        'End the turn without changes when nothing the request asks for can be built with what the catalog offers: say what is missing and that the draft is unchanged, and offer supported alternatives when there are any. Batches applied in this turn are discarded.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['explanation', 'missing', 'alternatives'],
        properties: {
          explanation: { type: 'string', description: 'At most 1200 characters, plain text.' },
          missing: {
            type: 'array',
            maxItems: 8,
            items: { type: 'string', description: 'What was asked that is not available.' },
          },
          alternatives: { type: 'array', maxItems: 8, items: option },
        },
      },
    },
  ];
}
