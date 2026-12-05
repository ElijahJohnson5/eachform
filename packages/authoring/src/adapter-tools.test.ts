// The tool loop through Claude and OpenAI (fake transports): the requests each step sends (tools,
// earlier steps replayed unchanged, every result of a step together) and the calls read back.
import { describe, expect, it } from 'vitest';

import type { ToolTurnRequest } from './adapter.ts';
import { createAnthropicAdapter } from './anthropic-adapter.ts';
import { createOpenAiAdapter } from './openai-adapter.ts';
import { fakeOpenAi, stubAnthropic } from './test-providers.ts';
import { toolDefinitions } from './tool-defs.ts';

const signal = new AbortController().signal;
const brief = { digest: `sha256:${'a'.repeat(64)}`, document: { brief: 2 } };

function request(exchanges: ToolTurnRequest['exchanges'] = []): ToolTurnRequest {
  return {
    system: 'system',
    brief,
    conversation: [],
    message: 'Rename the page',
    tools: toolDefinitions(),
    exchanges,
  };
}

const claudeReply = (content: unknown[], stop = 'tool_use') => ({
  id: 'msg',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  stop_reason: stop,
  content,
  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
});

describe('Claude tool steps', () => {
  it('sends the tools and replays its own blocks with all results in one message', async () => {
    const blocks = [
      { type: 'thinking', thinking: 'plan', signature: 'sig' },
      { type: 'tool_use', id: 'tu_1', name: 'plan_read', input: {} },
      { type: 'tool_use', id: 'tu_2', name: 'catalog_search', input: { query: 'x' } },
    ];
    const { client, calls } = stubAnthropic(() => claudeReply(blocks));
    const adapter = createAnthropicAdapter({ client });
    const first = await adapter.step?.(request(), signal);
    expect(first?.calls).toEqual([
      { id: 'tu_1', name: 'plan_read', input: {} },
      { id: 'tu_2', name: 'catalog_search', input: { query: 'x' } },
    ]);
    const sent = Object(calls[0]);
    expect(sent.tools.map((tool: { name: string }) => tool.name)).toEqual(
      toolDefinitions().map((tool) => tool.name),
    );
    expect(sent.tool_choice).toEqual({ type: 'auto' });
    expect(sent.output_config).toEqual({ effort: 'medium' });

    if (!first) throw new Error('no step');
    await adapter.step?.(
      request([
        {
          step: first,
          results: [
            { id: 'tu_1', content: '{}', isError: false },
            { id: 'tu_2', content: 'nothing', isError: true },
          ],
        },
      ]),
      signal,
    );
    const messages = Object(calls[1]).messages;
    expect(messages[1]).toEqual({ role: 'assistant', content: blocks });
    expect(messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'tu_1', content: '{}' },
        { type: 'tool_result', tool_use_id: 'tu_2', content: 'nothing', is_error: true },
      ],
    });
  });

  it('never runs a step cut off at the output limit', async () => {
    const { client } = stubAnthropic(() =>
      claudeReply(
        [{ type: 'tool_use', id: 't', name: 'plan_apply', input: { ops: [] } }],
        'max_tokens',
      ),
    );
    await expect(createAnthropicAdapter({ client }).step?.(request(), signal)).rejects.toThrow(
      /max_tokens/,
    );
  });
});

const openAiOutput = (output: unknown[]) =>
  new Response(
    JSON.stringify({
      id: 'resp',
      object: 'response',
      model: 'gpt',
      status: 'completed',
      output,
      usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

describe('OpenAI tool steps', () => {
  it('sends function tools and replays its own items with one output per call', async () => {
    const output = [
      { type: 'reasoning', id: 'rs', summary: [], encrypted_content: 'enc' },
      { type: 'function_call', id: 'fc', call_id: 'call_1', name: 'plan_read', arguments: '{}' },
      { type: 'function_call', id: 'fc2', call_id: 'call_2', name: 'finish', arguments: '{nope' },
    ];
    const { fetch, bodies } = fakeOpenAi(() => openAiOutput(output));
    const adapter = createOpenAiAdapter({ apiKey: () => 'key', fetch });
    const first = await adapter.step?.(request(), signal);
    expect(first?.calls).toEqual([
      { id: 'call_1', name: 'plan_read', input: {} },
      // Arguments that are not JSON reach the loop as they are, which refuses them.
      { id: 'call_2', name: 'finish', input: '{nope' },
    ]);
    const sent = Object(bodies[0]);
    expect(sent.store).toBe(false);
    expect(sent.include).toEqual(['reasoning.encrypted_content']);
    expect(sent.tools[0]).toMatchObject({ type: 'function', strict: false });
    if (!first) throw new Error('no step');
    await adapter.step?.(
      request([
        {
          step: first,
          results: [
            { id: 'call_1', content: '{}', isError: false },
            { id: 'call_2', content: 'bad input', isError: true },
          ],
        },
      ]),
      signal,
    );
    const input = Object(bodies[1]).input;
    expect(input.slice(1)).toEqual([
      ...output,
      { type: 'function_call_output', call_id: 'call_1', output: '{}' },
      { type: 'function_call_output', call_id: 'call_2', output: 'Error: bad input' },
    ]);
  });
});
