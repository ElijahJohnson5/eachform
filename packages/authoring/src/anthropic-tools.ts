/**
 * One step of a tool turn through Claude's Messages API (experience plan §8.3, ADR-0029). The
 * request is the tool-mode system prompt and the tool definitions (cached), the brief (cached) and
 * the request, then each earlier step of the turn: Claude's own content blocks sent back unchanged
 * (thinking included), and all results of that step's calls in one user message (`is_error` on a
 * refused call), or the loop's nudge when the step called no tool. `tool_choice` is `auto`: the
 * loop, not the API, makes the model end with a tool. Each tool input is untrusted and checked by
 * the loop before it runs (with eager input streaming a truncated input fails that check).
 */

import type Anthropic from '@anthropic-ai/sdk';

import { AdapterUnavailableError } from './adapter.ts';
import type { AdapterUsage, ToolCall, ToolStep, ToolTurnRequest } from './adapter.ts';
import { toolBriefText, toolTurnText } from './tool-prompt.ts';

type Message = Anthropic.Beta.BetaMessageParam;
type Block = Anthropic.Beta.BetaContentBlockParam;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The content blocks of an earlier step: Claude's own (`replay`), else rebuilt from its calls. */
function assistantBlocks(step: ToolStep): Block[] {
  const replay = step.replay;
  if (Array.isArray(replay) && replay.every(isRecord)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Claude's own blocks of this turn, sent back unchanged
    return replay as unknown as Block[];
  }
  return [
    ...(step.text ? [{ type: 'text' as const, text: step.text }] : []),
    ...step.calls.map((call) => ({
      type: 'tool_use' as const,
      id: call.id,
      name: call.name,
      input: call.input,
    })),
  ];
}

export function toolMessages(request: ToolTurnRequest): Message[] {
  const list: Message[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: toolBriefText(request), cache_control: { type: 'ephemeral' } },
        { type: 'text', text: toolTurnText(request) },
      ],
    },
  ];
  for (const exchange of request.exchanges) {
    const blocks = assistantBlocks(exchange.step);
    list.push({ role: 'assistant', content: blocks.length > 0 ? blocks : '(no answer)' });
    const results: Block[] = exchange.results.map((result) => ({
      type: 'tool_result',
      tool_use_id: result.id,
      content: result.content,
      ...(result.isError ? { is_error: true } : {}),
    }));
    list.push({
      role: 'user',
      content: [
        ...results,
        ...(exchange.nudge ? [{ type: 'text' as const, text: exchange.nudge }] : []),
      ],
    });
  }
  return list;
}

export function toolList(request: ToolTurnRequest): Anthropic.Beta.BetaTool[] {
  return request.tools.map((tool, index) => ({
    name: tool.name,
    description: tool.description,
    input_schema: { type: 'object', ...tool.inputSchema },
    eager_input_streaming: true,
    // The last definition closes the cached prefix (system prompt and tools).
    ...(index === request.tools.length - 1
      ? { cache_control: { type: 'ephemeral' as const } }
      : {}),
  }));
}

/** One step: Claude's reply as calls, with its blocks kept for the next step. */
export async function claudeToolStep(
  client: Anthropic,
  model: string,
  maxTokens: number,
  request: ToolTurnRequest,
  signal: AbortSignal,
  onUsage?: (usage: AdapterUsage) => void,
): Promise<ToolStep> {
  const started = performance.now();
  const response = await client.beta.messages
    .stream(
      {
        model,
        max_tokens: maxTokens,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' },
        system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
        tools: toolList(request),
        tool_choice: { type: 'auto' },
        messages: toolMessages(request),
      },
      { signal },
    )
    .finalMessage();
  onUsage?.({
    model: response.model,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
    milliseconds: Math.round(performance.now() - started),
  });
  // A cut-off step may hold a truncated tool input: never run it.
  if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
    throw new AdapterUnavailableError(`the model stopped: ${response.stop_reason}`);
  }
  const calls: ToolCall[] = [];
  const text: string[] = [];
  for (const block of response.content) {
    if (block.type === 'tool_use')
      calls.push({ id: block.id, name: block.name, input: block.input });
    else if (block.type === 'text') text.push(block.text);
  }
  return { text: text.join(''), calls, replay: JSON.parse(JSON.stringify(response.content)) };
}
