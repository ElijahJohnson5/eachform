// The OpenAI adapter's request and response handling, against a fake transport (no network).
import { afterEach, describe, expect, it, vi } from 'vitest';

import { adapterFromEnv } from './adapter-env.ts';
import type { AuthoringRequest } from './adapter.ts';
import { createOpenAiAdapter, DEFAULT_OPENAI_MODEL } from './openai-adapter.ts';
import { ENVELOPE_SCHEMA } from './result.ts';
import { openAiBody } from './test-providers.ts';

const KEY = 'test-key-not-real';

const request: AuthoringRequest = {
  system: 'SYSTEM',
  brief: { document: { brief: 1 }, digest: `sha256:${'0'.repeat(64)}` },
  conversation: [{ from: 'studio', text: 'earlier' }],
  message: 'now',
  repairs: [{ output: '{"kind":"x"}', reason: 'plan', problems: ['plan.audience.unknown_role'] }],
};

/** A transport answering every call (the SDK may retry once) with a fresh copy of `response`. */
function fake(response: Response) {
  return vi.fn<typeof fetch>().mockImplementation(() => Promise.resolve(response.clone()));
}

const signal = new AbortController().signal;

afterEach(() => vi.unstubAllEnvs());

describe('createOpenAiAdapter', () => {
  it('posts the prompt, brief, conversation and repair with a strict JSON Schema format', async () => {
    // The SDK would honour these; the adapter is pinned to OpenAI's API and sends no org headers.
    vi.stubEnv('OPENAI_BASE_URL', 'https://elsewhere.example/v1');
    vi.stubEnv('OPENAI_ORG_ID', 'org-elsewhere');
    const transport = fake(Response.json(openAiBody('{"kind":"clarify"}')));
    const usages: unknown[] = [];
    const adapter = createOpenAiAdapter({
      apiKey: () => KEY,
      fetch: transport,
      onUsage: (usage) => usages.push(usage),
    });
    expect(adapter.name).toBe(`openai:${DEFAULT_OPENAI_MODEL}`);
    expect(await adapter.propose(request, signal)).toEqual({ kind: 'clarify' });

    const [url, init] = transport.mock.calls[0] ?? [];
    expect(url instanceof Request ? url.url : url?.toString()).toBe(
      'https://api.openai.com/v1/responses',
    );
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('error');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${KEY}`);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.has('openai-organization')).toBe(false);
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : 'null');
    expect(body).toMatchObject({
      model: DEFAULT_OPENAI_MODEL,
      instructions: 'SYSTEM',
      text: {
        format: {
          type: 'json_schema',
          name: 'studio_authoring_result',
          schema: ENVELOPE_SCHEMA,
          strict: true,
        },
      },
      reasoning: { effort: 'medium' },
      store: false,
    });
    // The API caps prompt_cache_key at 64 characters.
    expect(body.prompt_cache_key).toMatch(/^[0-9a-f]{64}$/);
    expect(body.input).toHaveLength(3);
    expect(JSON.stringify(body.input[0])).toContain('earlier');
    expect(body.input[1]).toEqual({ role: 'assistant', content: '{"kind":"x"}' });
    expect(body.input[2].content).toContain('plan.audience.unknown_role');
    expect(usages).toEqual([
      expect.objectContaining({ inputTokens: 12, outputTokens: 6, cacheReadTokens: 4 }),
    ]);
  });

  it('uses the configured model', async () => {
    const transport = fake(Response.json(openAiBody('{}')));
    await createOpenAiAdapter({
      apiKey: () => KEY,
      model: 'gpt-6.2-sol',
      fetch: transport,
    }).propose(request, signal);
    const sent = transport.mock.calls[0]?.[1]?.body;
    expect(JSON.parse(typeof sent === 'string' ? sent : 'null').model).toBe('gpt-6.2-sol');
  });

  it.each([
    [
      'an HTTP error',
      Response.json({ error: { message: `bad key ${KEY}` } }, { status: 401 }),
      /HTTP 401$/,
    ],
    [
      'a rejected request, with its code and param',
      Response.json(
        {
          error: {
            message: `no such model, key ${KEY}`,
            code: 'model_not_found',
            param: 'model',
            type: 'invalid_request_error',
          },
        },
        { status: 400 },
      ),
      /HTTP 400 \(model_not_found, model\)$/,
    ],
    [
      'a rejected request whose code is free text',
      Response.json(
        { error: { message: 'x', code: `key ${KEY} is bad`, param: null } },
        { status: 400 },
      ),
      /HTTP 400$/,
    ],
    [
      'an incomplete response',
      Response.json(
        openAiBody('{"kind":', {
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
        }),
      ),
      /incomplete: max_output_tokens/,
    ],
    [
      'a refusal',
      Response.json(
        openAiBody('', {
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'refusal', refusal: 'I cannot help with that.' }],
            },
          ],
        }),
      ),
      /refused/,
    ],
    [
      'a body that is not JSON',
      new Response('<html>', { headers: { 'content-type': 'application/json' } }),
      /could not be read/,
    ],
    ['an answer over 1 MiB', Response.json(openAiBody('x'.repeat(1024 * 1024))), /too large/],
  ])(
    'fails closed on %s without echoing the provider body or key',
    async (_name, response, message) => {
      const adapter = createOpenAiAdapter({ apiKey: () => KEY, fetch: fake(response) });
      const error: unknown = await adapter
        .propose(request, signal)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).toMatch(message);
      expect(String(error)).not.toContain(KEY);
      expect(String(error)).not.toContain('cannot help');
    },
  );

  it('hands non-JSON output text to the parser', async () => {
    const adapter = createOpenAiAdapter({
      apiKey: () => KEY,
      fetch: fake(Response.json(openAiBody('not json'))),
    });
    expect(await adapter.propose(request, signal)).toBe('not json');
  });

  it('retries a server error once, then fails closed', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation(() =>
        Promise.resolve(
          Response.json(
            { error: { message: 'overloaded' } },
            { status: 503, headers: { 'retry-after-ms': '1' } },
          ),
        ),
      );
    const adapter = createOpenAiAdapter({ apiKey: () => KEY, fetch: transport });
    await expect(adapter.propose(request, signal)).rejects.toThrow(/HTTP 503/);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('makes no call without a key', async () => {
    const transport = fake(Response.json(openAiBody('{}')));
    const adapter = createOpenAiAdapter({ apiKey: () => undefined, fetch: transport });
    await expect(adapter.propose(request, signal)).rejects.toThrow(/not configured/);
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('adapterFromEnv for OpenAI', () => {
  it('needs the key and checks the model id', () => {
    expect(() => adapterFromEnv({ EACHFORM_AUTHORING_MODEL: 'openai' })).toThrow(/OPENAI_API_KEY/);
    expect(() =>
      adapterFromEnv({
        EACHFORM_AUTHORING_MODEL: 'openai',
        OPENAI_API_KEY: KEY,
        EACHFORM_AUTHORING_OPENAI_MODEL: 'Not a model!',
      }),
    ).toThrow(/EACHFORM_AUTHORING_OPENAI_MODEL/);
    const adapter = adapterFromEnv({
      EACHFORM_AUTHORING_MODEL: 'openai',
      OPENAI_API_KEY: KEY,
      EACHFORM_AUTHORING_OPENAI_MODEL: 'gpt-6.2-sol',
    });
    expect(adapter?.name).toBe('openai:gpt-6.2-sol');
  });
});
