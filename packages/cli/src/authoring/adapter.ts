/**
 * The authoring adapter interface (ADR-0023): one call per attempt, server-side only. An adapter
 * receives the generic system prompt, the brief (see `brief.ts`), the conversation so far as
 * plain text, the administrator's new message and, on a repair attempt, its own earlier output
 * with what was wrong with it. It returns **unknown** data: the engine parses it strictly
 * (`result.ts`) and checks any plan with the plan checker. An adapter has no credentials of the
 * host, no network access to the host, no records and no publication authority.
 *
 * Two implementations: `scripted-adapter.ts` (deterministic, for tests and the reference demo)
 * and `anthropic-adapter.ts` (a Claude model, only when explicitly configured).
 */

import type { Brief } from './brief.ts';

/** One earlier message of the conversation, as plain text. */
export interface ConversationLine {
  readonly from: 'admin' | 'studio';
  readonly text: string;
}

/** An earlier attempt in the same turn and why it was not accepted. */
export interface RepairAttempt {
  /** The adapter's output, serialized (bounded). */
  readonly output: string;
  /** `output`: not a valid result; `plan`: a plan the checker refused; `options`: bad options. */
  readonly reason: 'output' | 'plan';
  /** Parser problems or checker diagnostics, one per line. */
  readonly problems: readonly string[];
}

export interface AuthoringRequest {
  readonly system: string;
  readonly brief: Brief;
  readonly conversation: readonly ConversationLine[];
  readonly message: string;
  /** Earlier attempts of this turn, oldest first (empty on the first attempt). */
  readonly repairs: readonly RepairAttempt[];
}

/** What a real adapter reports about one call, for the trial record (never prompts or keys). */
export interface AdapterUsage {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly milliseconds: number;
}

export interface AuthoringAdapter {
  /** `scripted`, or the provider and model (e.g. `anthropic:claude-opus-5-5`). */
  readonly name: string;
  /**
   * One attempt. Resolves to the raw result (untrusted), or rejects when the provider is
   * unavailable, times out or refuses; the engine then explains and keeps the last valid draft.
   */
  readonly propose: (request: AuthoringRequest, signal: AbortSignal) => Promise<unknown>;
  /** Called after each call with its usage, when the adapter knows it. */
  readonly onUsage?: (usage: AdapterUsage) => void;
}

/** Thrown by an adapter when the provider gives no usable answer (refusal, truncation). */
export class AdapterUnavailableError extends Error {
  override readonly name = 'AdapterUnavailableError';
}
