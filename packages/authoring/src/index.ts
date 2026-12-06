/**
 * `@eachform/authoring`: Studio conversational draft authoring (ADR-0023). Server-side only. The
 * plan checker and lowering are `@eachform/authoring/plan`.
 *
 * - {@link createAuthoringEngine}: the host relay's engine (`StudioAuthoring` of
 *   `@eachform/server/studio`).
 * - {@link adapterFromEnv}: the scripted adapter or, only when explicitly configured, Claude or
 *   an OpenAI model.
 * - {@link buildBrief}, {@link selfContainedPlanSchema}: what a model sees (single-shot);
 *   {@link buildToolBrief}, {@link toolDefinitions}: what it sees in the tool loop (ADR-0029).
 */

export { AdapterUnavailableError } from './adapter.ts';
export type {
  AdapterUsage,
  AuthoringAdapter,
  AuthoringRequest,
  ConversationLine,
  RepairAttempt,
  ToolCall,
  ToolDefinition,
  ToolExchange,
  ToolResult,
  ToolStep,
  ToolTurnRequest,
} from './adapter.ts';
export { adapterFromEnv } from './adapter-env.ts';
export type { AdapterEnvironment } from './adapter-env.ts';
export { createAnthropicAdapter, DEFAULT_AUTHORING_MODEL } from './anthropic-adapter.ts';
export { createOpenAiAdapter, DEFAULT_OPENAI_MODEL } from './openai-adapter.ts';
export type { OpenAiAdapterOptions } from './openai-adapter.ts';
export { buildBrief, HOST_DECIDES_NOTE } from './brief.ts';
export type { Brief, BriefBase } from './brief.ts';
export { createAuthoringEngine } from './engine.ts';
export { problemText, tenantRefusal } from './tenant-text.ts';
export type { TenantProblem, TenantRefusal, TenantWords } from './tenant-text.ts';
export type { AuthoringEngineOptions } from './engine.ts';
export { parsePreviewFixtures } from './fixtures.ts';
export type { PreviewFixtures } from './fixtures.ts';
export { nextPhase, refusal } from './loop.ts';
export { SYSTEM_PROMPT } from './prompt.ts';
export { ENVELOPE_SCHEMA, parseAuthoringResult } from './result.ts';
export type { AuthoringEnvelope, AuthoringResult } from './result.ts';
export { selfContainedPlanSchema } from './schema-bundle.ts';
export { createScriptedAdapter, parseScript } from './scripted-adapter.ts';
export type { AuthoringScript, ScriptStep } from './scripted-adapter.ts';
export { runTurn, MAX_REPAIRS } from './turn.ts';
export { MAX_TOOL_CALLS, runToolLoop } from './tool-loop.ts';
export { toolDefinitions, TOOL_NAMES } from './tool-defs.ts';
export { buildToolBrief, TOOL_SYSTEM_PROMPT } from './tool-prompt.ts';
export { outlineOf } from './outline.ts';
export type {
  Comparator,
  ConditionField,
  DraftOutline,
  OutlineComputed,
  OutlineField,
  OutlineFieldRules,
  OutlinePage,
  OutlineRegion,
  OutlineRegionPanel,
  OutlineRule,
  OutlineView,
} from './outline.ts';
export type { OutlineBoard } from './outline-board.ts';
export { DRAFT_MOVED } from './engine-turns.ts';
