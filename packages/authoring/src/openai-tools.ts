/**
 * A tool turn's input and output through OpenAI's Responses API (experience plan §8.3, ADR-0029).
 * Function tools are not `strict` (the operation schema uses `oneOf` and `$defs` that strict mode
 * does not take); the loop checks every call. With `store: false` the model's own output items
 * (reasoning with its encrypted content, function calls) are sent back unchanged on the next
 * step, followed by one `function_call_output` per call. OpenAI has no error flag on a result, so
 * a refused call's output starts with `Error:`.
 */

import type OpenAI from 'openai';

import { AdapterUnavailableError } from './adapter.ts';
import type { ToolCall, ToolStep, ToolTurnRequest } from './adapter.ts';
import { toolBriefText, toolTurnText } from './tool-prompt.ts';

type Item = OpenAI.Responses.ResponseInputItem;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function openAiTools(request: ToolTurnRequest): OpenAI.Responses.FunctionTool[] {
  return request.tools.map((tool) => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: { ...tool.inputSchema },
    strict: false,
  }));
}

/** The earlier step's output items: the model's own (`replay`), else rebuilt from its calls. */
function stepItems(step: ToolStep): Item[] {
  if (Array.isArray(step.replay) && step.replay.every(isRecord)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the model's own items of this turn, sent back unchanged
    return step.replay as unknown as Item[];
  }
  return [
    ...(step.text ? [{ role: 'assistant' as const, content: step.text }] : []),
    ...step.calls.map((call) => ({
      type: 'function_call' as const,
      call_id: call.id,
      name: call.name,
      arguments: JSON.stringify(call.input ?? null),
    })),
  ];
}

export function openAiToolInput(request: ToolTurnRequest): Item[] {
  const items: Item[] = [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: toolBriefText(request) },
        { type: 'input_text', text: toolTurnText(request) },
      ],
    },
  ];
  for (const exchange of request.exchanges) {
    items.push(...stepItems(exchange.step));
    for (const result of exchange.results) {
      items.push({
        type: 'function_call_output',
        call_id: result.id,
        output: result.isError ? `Error: ${result.content}` : result.content,
      });
    }
    if (exchange.nudge) items.push({ role: 'user', content: exchange.nudge });
  }
  return items;
}

/** The step in a Responses API output: its function calls, its text, and the items to replay. */
export function openAiToolStep(output: unknown): ToolStep {
  if (!Array.isArray(output)) throw new AdapterUnavailableError('the provider sent no output');
  const calls: ToolCall[] = [];
  let text = '';
  for (const item of output) {
    if (!isRecord(item)) continue;
    if (item['type'] === 'function_call') {
      const id = item['call_id'];
      const name = item['name'];
      const args = item['arguments'];
      if (typeof id !== 'string' || typeof name !== 'string') continue;
      let input: unknown = args;
      if (typeof args === 'string') {
        try {
          input = JSON.parse(args);
        } catch {
          // Not JSON: the loop refuses the call and tells the model.
          input = args;
        }
      }
      calls.push({ id, name, input });
    } else if (item['type'] === 'message' && Array.isArray(item['content'])) {
      for (const part of item['content']) {
        if (!isRecord(part)) continue;
        if (part['type'] === 'refusal') throw new AdapterUnavailableError('the model refused');
        if (part['type'] === 'output_text' && typeof part['text'] === 'string')
          text += part['text'];
      }
    }
  }
  return { text, calls, replay: JSON.parse(JSON.stringify(output)) };
}
