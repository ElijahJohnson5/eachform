/**
 * The authoring adapter interface (ADR-0023): one call per attempt, server-side only. An adapter
 * receives the generic system prompt, the brief (see `brief.ts`), the conversation so far as
 * plain text, the administrator's new message and, on a repair attempt, its own earlier output
 * with what was wrong with it. It returns **unknown** data: the engine parses it strictly
 * (`result.ts`) and checks any plan with the plan checker. An adapter has no credentials of the
 * host, no network access to the host, no records and no publication authority.
 *
 * Since E3-b a turn is normally a bounded tool loop (`tool-loop.ts`): the adapter's `step` is
 * called once per model step with the tools, the turn so far and the tool results; `propose` is
 * the single-shot fallback. Implementations: `scripted-adapter.ts` (deterministic, for tests and
 * the reference demo), `anthropic-adapter.ts` and `openai-adapter.ts` (only when explicitly
 * configured).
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

/** A tool the model may call in a tool turn (`tool-defs.ts`): provider-neutral. */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** JSON Schema (2020-12) of the call's input object. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** One tool call the model made (its input is untrusted: the loop validates it). */
export interface ToolCall {
  /** The provider's call id, echoed with its result. */
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

/** What one tool call returned to the model. */
export interface ToolResult {
  readonly id: string;
  readonly content: string;
  readonly isError: boolean;
}

/** One model step of a tool turn: what it said and the tools it called. */
export interface ToolStep {
  /** Text the model wrote besides its calls (not shown to the administrator). */
  readonly text: string;
  readonly calls: readonly ToolCall[];
  /**
   * The provider's own record of the step (for example Claude's content blocks with thinking),
   * sent back unchanged on the next step by the same adapter. Opaque to the loop.
   */
  readonly replay?: unknown;
}

/** A step and the results of its calls, as the next step's history. */
export interface ToolExchange {
  readonly step: ToolStep;
  readonly results: readonly ToolResult[];
  /** When the step called no tool: what the loop tells the model (sent as the next user text). */
  readonly nudge?: string;
}

/** One step of a tool turn (experience plan §8.3, ADR-0029). */
export interface ToolTurnRequest {
  readonly system: string;
  /** The tool-mode brief (pins, roles, the capability index and the draft summary). */
  readonly brief: Brief;
  readonly conversation: readonly ConversationLine[];
  readonly message: string;
  readonly tools: readonly ToolDefinition[];
  /** This turn's earlier steps, oldest first (empty on the first step). */
  readonly exchanges: readonly ToolExchange[];
}

export interface AuthoringAdapter {
  /** `scripted`, or the provider and model (e.g. `anthropic:claude-opus-5-5`). */
  readonly name: string;
  /**
   * One attempt of the single-shot path (`mode: "single-shot"`). Resolves to the raw result
   * (untrusted), or rejects when the provider is unavailable, times out or refuses; the engine
   * then explains and keeps the last valid draft.
   */
  readonly propose: (request: AuthoringRequest, signal: AbortSignal) => Promise<unknown>;
  /**
   * One step of a tool turn: the model's next tool calls. Rejects like `propose`. An adapter
   * without it runs only single-shot turns.
   */
  readonly step?: (request: ToolTurnRequest, signal: AbortSignal) => Promise<ToolStep>;
  /** Called after each call with its usage, when the adapter knows it. */
  readonly onUsage?: (usage: AdapterUsage) => void;
}

/** Thrown by an adapter when the provider gives no usable answer (refusal, truncation). */
export class AdapterUnavailableError extends Error {
  override readonly name = 'AdapterUnavailableError';
}
