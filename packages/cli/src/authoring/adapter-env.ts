/**
 * Which authoring adapter a host runs, from its environment (ADR-0023). Authoring is off unless
 * `EACHFORM_AUTHORING_MODEL` names an adapter:
 *
 * - `scripted`: the deterministic adapter, answering from the JSON script at
 *   `EACHFORM_AUTHORING_SCRIPT` (tests and the reference demo);
 * - `anthropic`: Claude through the official SDK. Needs `ANTHROPIC_API_KEY` in the host's
 *   environment (checked for presence only here; the SDK reads it). `EACHFORM_AUTHORING_ANTHROPIC_MODEL`
 *   overrides the model id;
 * - `openai`: an OpenAI model through the Responses API. Needs `OPENAI_API_KEY` (checked for
 *   presence here; read only when a call is made, to set its authorization header).
 *   `EACHFORM_AUTHORING_OPENAI_MODEL` overrides the model id.
 *
 * Neither key is ever logged, copied into a document or sent anywhere but its own provider.
 *
 * Anything else is a configuration error, so a typo never silently turns a provider on or off.
 */

import { readFileSync } from 'node:fs';

import type { AdapterUsage, AuthoringAdapter } from './adapter.ts';
import { createAnthropicAdapter } from './anthropic-adapter.ts';
import { createOpenAiAdapter } from './openai-adapter.ts';
import { createScriptedAdapter, parseScript } from './scripted-adapter.ts';

export type AdapterEnvironment = Readonly<Record<string, string | undefined>>;

const MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,63}$/;

function modelId(env: AdapterEnvironment, name: string): string | undefined {
  const model = env[name];
  if (model === undefined || model === '') return undefined;
  if (!MODEL_ID.test(model)) throw new TypeError(`${name} is not a model id`);
  return model;
}

/** The configured adapter, or `undefined` when authoring is off. Throws on a bad configuration. */
export function adapterFromEnv(
  env: AdapterEnvironment,
  onUsage?: (usage: AdapterUsage) => void,
): AuthoringAdapter | undefined {
  const kind = env['EACHFORM_AUTHORING_MODEL'];
  if (kind === undefined || kind === '') return undefined;
  if (kind === 'scripted') {
    const path = env['EACHFORM_AUTHORING_SCRIPT'];
    if (!path)
      throw new TypeError('EACHFORM_AUTHORING_MODEL=scripted needs EACHFORM_AUTHORING_SCRIPT');
    return createScriptedAdapter(parseScript(JSON.parse(readFileSync(path, 'utf8'))));
  }
  if (kind === 'anthropic') {
    if (!env['ANTHROPIC_API_KEY']) {
      throw new TypeError('EACHFORM_AUTHORING_MODEL=anthropic needs ANTHROPIC_API_KEY to be set');
    }
    const model = modelId(env, 'EACHFORM_AUTHORING_ANTHROPIC_MODEL');
    return createAnthropicAdapter({
      ...(model ? { model } : {}),
      ...(onUsage ? { onUsage } : {}),
    });
  }
  if (kind === 'openai') {
    if (!env['OPENAI_API_KEY']) {
      throw new TypeError('EACHFORM_AUTHORING_MODEL=openai needs OPENAI_API_KEY to be set');
    }
    const model = modelId(env, 'EACHFORM_AUTHORING_OPENAI_MODEL');
    return createOpenAiAdapter({
      apiKey: () => env['OPENAI_API_KEY'],
      ...(model ? { model } : {}),
      ...(onUsage ? { onUsage } : {}),
    });
  }
  throw new TypeError('EACHFORM_AUTHORING_MODEL must be `scripted`, `anthropic` or `openai`');
}
