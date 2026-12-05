// Shared fake provider transports for the authoring tests (not exported from the package entry).
// They answer like the recorded shapes of each API, so no test reaches the network.
import type Anthropic from '@anthropic-ai/sdk';

import { DEFAULT_AUTHORING_MODEL } from './anthropic-adapter.ts';
import { DEFAULT_OPENAI_MODEL } from './openai-adapter.ts';

/** A Messages API response with one text block after a thinking block. */
export function anthropicMessage(stop: string, text: string): Record<string, unknown> {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: DEFAULT_AUTHORING_MODEL,
    stop_reason: stop,
    content: [
      { type: 'thinking', thinking: '', signature: 'test' },
      { type: 'text', text },
    ],
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
  };
}

/** A stub Anthropic client whose streams answer with `answer(call)` (or throw it). */
export function stubAnthropic(answer: (call: number) => Record<string, unknown> | Error): {
  client: Anthropic;
  calls: unknown[];
} {
  const calls: unknown[] = [];
  let count = 0;
  const client = {
    beta: {
      messages: {
        stream(params: unknown) {
          calls.push(params);
          const result = answer(count);
          count += 1;
          return {
            finalMessage: () =>
              result instanceof Error ? Promise.reject(result) : Promise.resolve(result),
          };
        },
      },
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the adapter uses only this
  return { client: client as unknown as Anthropic, calls };
}

/** A Responses API body (`status`, `output`, `usage`) with one output text. */
export function openAiBody(
  text: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'resp_test',
    object: 'response',
    model: DEFAULT_OPENAI_MODEL,
    status: 'completed',
    error: null,
    incomplete_details: null,
    output: [
      { type: 'reasoning', id: 'rs_test', summary: [] },
      {
        type: 'message',
        id: 'msg_test',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      },
    ],
    usage: {
      input_tokens: 12,
      input_tokens_details: { cached_tokens: 4 },
      output_tokens: 6,
      output_tokens_details: { reasoning_tokens: 2 },
      total_tokens: 18,
    },
    ...overrides,
  };
}

/** A fake `fetch` answering each call with `answer(call)`, recording the request bodies. */
export function fakeOpenAi(answer: (call: number) => Response): {
  fetch: typeof fetch;
  bodies: unknown[];
} {
  const bodies: unknown[] = [];
  let count = 0;
  const transport: typeof fetch = (_url, init) => {
    bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : 'null'));
    count += 1;
    return Promise.resolve(answer(count - 1));
  };
  return { fetch: transport, bodies };
}
