// Which model Studio runs for an M5′ run, from the owner's environment. Keys are only ever passed
// through to the app's process environment: never printed, logged or written to a file.
import { readFileSync } from 'node:fs';

import { REPO } from '../managed/service.ts';

export type ModelChoice =
  | {
      readonly kind: 'anthropic' | 'openai';
      /** The model id the adapter will call (configured, or the adapter's default). */
      readonly model: string;
      readonly configured: boolean;
      /** What the app gets: the adapter switch and the optional model override. */
      readonly env: Readonly<Record<string, string>>;
    }
  | { readonly kind: 'scripted'; readonly model: 'scripted'; readonly script: string }
  | { readonly kind: 'none'; readonly reason: string };

/** The adapter's default model id, read from its source (the freeze records the exact id). */
function adapterDefault(file: string, constant: string): string {
  const source = readFileSync(`${REPO}packages/authoring/src/${file}`, 'utf8');
  return new RegExp(`${constant} = '([^']+)'`).exec(source)?.[1] ?? 'unknown';
}

/**
 * The model for the run. `EACHFORM_AUTHORING_MODEL` picks the provider when set; otherwise an
 * `ANTHROPIC_API_KEY` or an `OPENAI_API_KEY` in the environment does (Anthropic first). With
 * `scripted` set, Studio answers from `script` (a dry run, no paid calls).
 */
export function chooseModel(
  env: Readonly<Record<string, string | undefined>>,
  scripted: string | undefined,
): ModelChoice {
  if (scripted !== undefined) return { kind: 'scripted', model: 'scripted', script: scripted };
  const asked = env['EACHFORM_AUTHORING_MODEL'];
  const kind =
    asked === 'anthropic' || asked === 'openai'
      ? asked
      : asked !== undefined && asked !== ''
        ? undefined
        : env['ANTHROPIC_API_KEY']
          ? 'anthropic'
          : env['OPENAI_API_KEY']
            ? 'openai'
            : undefined;
  if (kind === undefined) {
    return {
      kind: 'none',
      reason:
        asked !== undefined && asked !== ''
          ? `EACHFORM_AUTHORING_MODEL=${asked} is not a real model provider (use anthropic or openai).`
          : 'No model key is set: neither ANTHROPIC_API_KEY nor OPENAI_API_KEY is in your environment.',
    };
  }
  const keyName = kind === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
  if (!env[keyName]) {
    return { kind: 'none', reason: `EACHFORM_AUTHORING_MODEL=${kind} needs ${keyName} to be set.` };
  }
  const overrideName =
    kind === 'anthropic' ? 'EACHFORM_AUTHORING_ANTHROPIC_MODEL' : 'EACHFORM_AUTHORING_OPENAI_MODEL';
  const override = env[overrideName];
  const model =
    override !== undefined && override !== ''
      ? override
      : kind === 'anthropic'
        ? adapterDefault('anthropic-adapter.ts', 'DEFAULT_AUTHORING_MODEL')
        : adapterDefault('openai-adapter.ts', 'DEFAULT_OPENAI_MODEL');
  return {
    kind,
    model,
    configured: override !== undefined && override !== '',
    env: {
      EACHFORM_AUTHORING_MODEL: kind,
      ...(override !== undefined && override !== '' ? { [overrideName]: override } : {}),
    },
  };
}

/** The app environment for a model choice (the key itself is inherited, never copied here). */
export function modelEnv(choice: ModelChoice): Record<string, string> {
  switch (choice.kind) {
    case 'scripted':
      return { EACHFORM_AUTHORING_MODEL: 'scripted', EACHFORM_AUTHORING_SCRIPT: choice.script };
    case 'anthropic':
    case 'openai':
      return { ...choice.env };
    default:
      throw new Error(choice.reason);
  }
}
