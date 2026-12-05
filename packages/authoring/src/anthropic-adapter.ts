/**
 * The Claude authoring adapter (ADR-0023, tentative): one Messages API call per attempt (single-shot)
 * or per tool-loop step (`anthropic-tools.ts`, ADR-0029) through the official SDK, used only when the host explicitly configures it
 * (`EACHFORM_AUTHORING_MODEL=anthropic`; the SDK reads its own credentials from the environment).
 * Structured outputs constrain the reply to the result envelope; the engine still parses and
 * checks every reply as untrusted.
 *
 * Request shape: the generic system prompt (cached), the brief as the first user message (cached:
 * it is stable across the attempts of a turn), the conversation and new message, and on a repair
 * the earlier output (as the assistant turn) with the problems. Adaptive thinking at `medium`
 * effort; server-side refusal fallback. Nothing else is sent: no credentials, records, user
 * identities or other tenants' data (the brief holds none).
 */

import Anthropic from '@anthropic-ai/sdk';

import { AdapterUnavailableError } from './adapter.ts';
import type { AdapterUsage, AuthoringAdapter, AuthoringRequest } from './adapter.ts';
import { claudeToolStep } from './anthropic-tools.ts';
import { boundedOutput, briefText, repairText, turnText } from './prompt.ts';
import { ENVELOPE_SCHEMA } from './result.ts';

export const DEFAULT_AUTHORING_MODEL = 'claude-opus-5-5';
const MAX_TOKENS = 32_000;
const TIMEOUT_MS = 120_000;

export interface AnthropicAdapterOptions {
  /** Model id; default {@link DEFAULT_AUTHORING_MODEL}. */
  readonly model?: string;
  /** A preconfigured client (tests); default: `new Anthropic()` from the environment. */
  readonly client?: Anthropic;
  readonly onUsage?: (usage: AdapterUsage) => void;
}

function messages(request: AuthoringRequest): Anthropic.Beta.BetaMessageParam[] {
  const list: Anthropic.Beta.BetaMessageParam[] = [
    {
      role: 'user',
      content: [
        { type: 'text', text: briefText(request), cache_control: { type: 'ephemeral' } },
        { type: 'text', text: turnText(request) },
      ],
    },
  ];
  for (const attempt of request.repairs) {
    list.push({ role: 'assistant', content: boundedOutput(attempt.output) });
    list.push({ role: 'user', content: repairText(attempt) });
  }
  return list;
}

/** A Claude adapter. The API key is never read or handled here; the SDK takes it from its env. */
export function createAnthropicAdapter(options: AnthropicAdapterOptions = {}): AuthoringAdapter {
  const model = options.model ?? DEFAULT_AUTHORING_MODEL;
  const client = options.client ?? new Anthropic({ maxRetries: 1, timeout: TIMEOUT_MS });
  return {
    name: `anthropic:${model}`,
    ...(options.onUsage ? { onUsage: options.onUsage } : {}),
    step: (request, signal) =>
      claudeToolStep(client, model, MAX_TOKENS, request, signal, options.onUsage),
    async propose(request, signal) {
      const started = performance.now();
      const response = await client.beta.messages
        .stream(
          {
            model,
            max_tokens: MAX_TOKENS,
            betas: ['server-side-fallback-2026-07-01'],
            fallbacks: 'default',
            thinking: { type: 'adaptive' },
            output_config: {
              effort: 'medium',
              format: { type: 'json_schema', schema: ENVELOPE_SCHEMA },
            },
            system: [{ type: 'text', text: request.system, cache_control: { type: 'ephemeral' } }],
            messages: messages(request),
          },
          { signal },
        )
        .finalMessage();
      options.onUsage?.({
        model: response.model,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
        milliseconds: Math.round(performance.now() - started),
      });
      if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
        throw new AdapterUnavailableError(`the model stopped: ${response.stop_reason}`);
      }
      const text = response.content
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('');
      try {
        return JSON.parse(text);
      } catch {
        // Not JSON at all: hand the text to the parser, which explains it as invalid output.
        return text;
      }
    },
  };
}
