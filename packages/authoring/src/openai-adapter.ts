/**
 * The OpenAI authoring adapter (ADR-0023, tentative): one Responses API call per attempt
 * (single-shot) or per tool-loop step (`openai-tools.ts`, ADR-0029) through
 * the official `openai` SDK (pinned in the pnpm catalog), used only when the host explicitly
 * configures it (`EACHFORM_AUTHORING_MODEL=openai` and `OPENAI_API_KEY`). Structured outputs
 * (`text.format` `json_schema`, `strict: true`) constrain the reply to the result envelope; the
 * engine still parses and checks every reply as untrusted.
 *
 * Request shape (checked against OpenAI's API reference, Structured Outputs guide and the SDK
 * README on 2026-12-04): the generic system prompt as `instructions`, the brief and the turn as
 * one user message, a repair as the earlier output (assistant) and the problems (user);
 * `reasoning.effort` `medium`; `store: false` so OpenAI keeps no response for later retrieval.
 * Nothing else is sent: no host credentials, records, user identities or other tenants' data.
 *
 * The client is pinned to OpenAI's API (`baseURL`; the SDK would otherwise honour
 * `OPENAI_BASE_URL`), refuses redirects, bounds the response size, retries once (like the Claude
 * adapter) and times out after 120 s. Failures fail closed: an API error, a non-`completed`
 * status (for example `incomplete` at the output limit) or a refusal rejects with
 * {@link AdapterUnavailableError}, whose message never carries the provider's body or the key.
 */

import OpenAI, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from 'openai';

import { AdapterUnavailableError } from './adapter.ts';
import type { AdapterUsage, AuthoringAdapter, AuthoringRequest } from './adapter.ts';
import { openAiToolInput, openAiTools, openAiToolStep } from './openai-tools.ts';
import { boundedOutput, briefText, repairText, turnText } from './prompt.ts';
import { ENVELOPE_SCHEMA } from './result.ts';

/** OpenAI's documented default recommendation (models page, 2026-12-04). */
export const DEFAULT_OPENAI_MODEL = 'gpt-6.2-astra';
const BASE_URL = 'https://api.openai.com/v1';
const MAX_OUTPUT_TOKENS = 32_000;
const TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface OpenAiAdapterOptions {
  /** Returns the API key when a call is made (never stored, logged or echoed by the adapter). */
  readonly apiKey: () => string | undefined;
  /** Model id; default {@link DEFAULT_OPENAI_MODEL}. */
  readonly model?: string;
  /** The SDK's transport (tests pass a fake); default global `fetch`. */
  readonly fetch?: typeof fetch;
  readonly onUsage?: (usage: AdapterUsage) => void;
}

function input(request: AuthoringRequest): OpenAI.Responses.ResponseInput {
  const items: OpenAI.Responses.ResponseInput = [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: briefText(request) },
        { type: 'input_text', text: turnText(request) },
      ],
    },
  ];
  for (const attempt of request.repairs) {
    items.push({ role: 'assistant', content: boundedOutput(attempt.output) });
    items.push({ role: 'user', content: repairText(attempt) });
  }
  return items;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;

/** The text of the response's `output_text` parts; throws on a refusal. */
function outputText(output: unknown): string {
  if (!Array.isArray(output)) throw new AdapterUnavailableError('the provider sent no output');
  let text = '';
  for (const item of output) {
    if (!isRecord(item) || item['type'] !== 'message' || !Array.isArray(item['content'])) continue;
    for (const part of item['content']) {
      if (!isRecord(part)) continue;
      if (part['type'] === 'refusal') throw new AdapterUnavailableError('the model refused');
      if (part['type'] === 'output_text' && typeof part['text'] === 'string') text += part['text'];
    }
  }
  return text;
}

/** The SDK's transport: no redirects, and no answer larger than {@link MAX_RESPONSE_BYTES}. */
function boundedFetch(transport: typeof fetch): typeof fetch {
  return async (url, init) => {
    const response = await transport(url, { ...init, redirect: 'error' });
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > MAX_RESPONSE_BYTES) {
      throw new AdapterUnavailableError('the provider answer is too large');
    }
    return new Response(bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}

const IDENTIFIER = /^[A-Za-z0-9_.[\]-]{1,64}$/;

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : undefined;
}

/** A safe description of an SDK failure: the kind, HTTP status and error code, never the body. */
function failure(error: unknown): AdapterUnavailableError {
  if (error instanceof AdapterUnavailableError) return error;
  // The SDK reports a transport failure as a connection error; ours (a too-large answer) is its cause.
  if (error instanceof Error && error.cause instanceof AdapterUnavailableError) return error.cause;
  if (error instanceof APIConnectionTimeoutError) {
    return new AdapterUnavailableError('the provider timed out');
  }
  if (error instanceof APIUserAbortError) {
    return new AdapterUnavailableError('the request was cancelled');
  }
  if (error instanceof APIError && typeof error.status === 'number') {
    // The error's code and param are short identifiers (e.g. `model_not_found`, `model`) that say
    // what was rejected; they are kept only if they look like identifiers, never free text.
    const detail = [identifier(error.code), identifier(error.param)].filter(Boolean).join(', ');
    return new AdapterUnavailableError(
      `the provider answered HTTP ${error.status}${detail ? ` (${detail})` : ''}`,
    );
  }
  if (error instanceof APIConnectionError) {
    return new AdapterUnavailableError('the provider could not be reached');
  }
  return new AdapterUnavailableError('the provider answer could not be read');
}

/** An OpenAI adapter. */
export function createOpenAiAdapter(options: OpenAiAdapterOptions): AuthoringAdapter {
  const model = options.model ?? DEFAULT_OPENAI_MODEL;
  const transport = boundedFetch(options.fetch ?? fetch);
  let client: { readonly key: string; readonly sdk: OpenAI } | undefined;
  const clientFor = (key: string): OpenAI => {
    if (client?.key !== key) {
      client = {
        key,
        sdk: new OpenAI({
          apiKey: key,
          baseURL: BASE_URL,
          organization: null,
          project: null,
          maxRetries: 1,
          timeout: TIMEOUT_MS,
          fetch: transport,
        }),
      };
    }
    return client.sdk;
  };
  /** One Responses API call; the completed response body, or why there is none. */
  async function respond(
    params: Pick<
      OpenAI.Responses.ResponseCreateParamsNonStreaming,
      'instructions' | 'input' | 'text' | 'tools' | 'tool_choice' | 'include' | 'prompt_cache_key'
    >,
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>> {
    const key = options.apiKey();
    if (!key) throw new AdapterUnavailableError('the provider is not configured');
    const started = performance.now();
    let body: unknown;
    try {
      body = await clientFor(key).responses.create(
        {
          ...params,
          model,
          reasoning: { effort: 'medium' },
          max_output_tokens: MAX_OUTPUT_TOKENS,
          store: false,
        },
        { signal },
      );
    } catch (error) {
      throw failure(error);
    }
    if (!isRecord(body)) throw new AdapterUnavailableError('the provider answer is not a response');
    const usage = isRecord(body['usage']) ? body['usage'] : {};
    const cached = isRecord(usage['input_tokens_details']) ? usage['input_tokens_details'] : {};
    options.onUsage?.({
      model: typeof body['model'] === 'string' ? body['model'] : model,
      inputTokens: count(usage['input_tokens']),
      outputTokens: count(usage['output_tokens']),
      cacheReadTokens: count(cached['cached_tokens']),
      milliseconds: Math.round(performance.now() - started),
    });
    if (body['status'] !== 'completed') {
      const details = isRecord(body['incomplete_details']) ? body['incomplete_details'] : {};
      const reason = typeof details['reason'] === 'string' ? `: ${details['reason']}` : '';
      throw new AdapterUnavailableError(
        `the response is ${String(body['status']).slice(0, 24)}${reason.slice(0, 40)}`,
      );
    }
    return body;
  }

  return {
    name: `openai:${model}`,
    ...(options.onUsage ? { onUsage: options.onUsage } : {}),
    async step(request, signal) {
      const body = await respond(
        {
          instructions: request.system,
          input: openAiToolInput(request),
          tools: openAiTools(request),
          tool_choice: 'auto',
          include: ['reasoning.encrypted_content'],
          prompt_cache_key: request.brief.digest.replace(/^sha256:/, '').slice(0, 64),
        },
        signal,
      );
      return openAiToolStep(body['output']);
    },
    async propose(request, signal) {
      const body = await respond(
        {
          instructions: request.system,
          input: input(request),
          text: {
            format: {
              type: 'json_schema',
              name: 'studio_authoring_result',
              schema: ENVELOPE_SCHEMA,
              strict: true,
            },
          },
          // At most 64 characters: the digest's hex, without its `sha256:` prefix.
          prompt_cache_key: request.brief.digest.replace(/^sha256:/, '').slice(0, 64),
        },
        signal,
      );
      const text = outputText(body['output']);
      try {
        return JSON.parse(text);
      } catch {
        // Not JSON at all: hand the text to the parser, which explains it as invalid output.
        return text;
      }
    },
  };
}
