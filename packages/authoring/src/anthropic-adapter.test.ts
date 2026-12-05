// The Claude adapter's request and response handling, against a stub client (no network).
import { describe, expect, it } from 'vitest';

import { adapterFromEnv } from './adapter-env.ts';
import type { AuthoringRequest } from './adapter.ts';
import { createAnthropicAdapter, DEFAULT_AUTHORING_MODEL } from './anthropic-adapter.ts';
import { ENVELOPE_SCHEMA } from './result.ts';
import { anthropicMessage, stubAnthropic } from './test-providers.ts';

function stub(response: Record<string, unknown>) {
  return stubAnthropic(() => response);
}

const request: AuthoringRequest = {
  system: 'SYSTEM',
  brief: { document: { brief: 1 }, digest: `sha256:${'0'.repeat(64)}` },
  conversation: [{ from: 'admin', text: 'earlier' }],
  message: 'now',
  repairs: [{ output: '{"kind":"x"}', reason: 'output', problems: ['bad kind'] }],
};

const message = anthropicMessage;

describe('createAnthropicAdapter', () => {
  it('sends the prompt, brief, conversation and repair with structured outputs', async () => {
    const { client, calls } = stub(message('end_turn', '{"kind":"clarify"}'));
    const usages: unknown[] = [];
    const adapter = createAnthropicAdapter({ client, onUsage: (usage) => usages.push(usage) });
    expect(adapter.name).toBe(`anthropic:${DEFAULT_AUTHORING_MODEL}`);
    expect(await adapter.propose(request, new AbortController().signal)).toEqual({
      kind: 'clarify',
    });
    expect(calls[0]).toMatchObject({
      model: DEFAULT_AUTHORING_MODEL,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: ENVELOPE_SCHEMA } },
      system: [{ type: 'text', text: 'SYSTEM', cache_control: { type: 'ephemeral' } }],
    });
    const messages = Reflect.get(Object(calls[0]), 'messages');
    expect(messages).toHaveLength(3);
    expect(JSON.stringify(messages[0])).toContain('earlier');
    expect(messages[1]).toEqual({ role: 'assistant', content: '{"kind":"x"}' });
    expect(messages[2].content).toContain('bad kind');
    expect(usages).toEqual([
      expect.objectContaining({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 3 }),
    ]);
  });

  it('treats a refusal or truncation as unavailable, and non-JSON text as output to parse', async () => {
    const signal = new AbortController().signal;
    await Promise.all(
      ['refusal', 'max_tokens'].map(async (stop) => {
        const { client } = stub(message(stop, '{}'));
        await expect(createAnthropicAdapter({ client }).propose(request, signal)).rejects.toThrow(
          /stopped/,
        );
      }),
    );
    const { client } = stub(message('end_turn', 'not json'));
    expect(await createAnthropicAdapter({ client }).propose(request, signal)).toBe('not json');
  });
});

describe('adapterFromEnv', () => {
  it('is off unless configured, and never guesses', () => {
    expect(adapterFromEnv({})).toBeUndefined();
    expect(() => adapterFromEnv({ EACHFORM_AUTHORING_MODEL: 'claude' })).toThrow(
      /scripted|anthropic/,
    );
    expect(() => adapterFromEnv({ EACHFORM_AUTHORING_MODEL: 'anthropic' })).toThrow(
      /ANTHROPIC_API_KEY/,
    );
    expect(() => adapterFromEnv({ EACHFORM_AUTHORING_MODEL: 'scripted' })).toThrow(
      /EACHFORM_AUTHORING_SCRIPT/,
    );
  });
});
