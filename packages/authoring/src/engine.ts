/**
 * The Studio authoring engine (ADR-0023, ADR-0029): implements the server SDK's `StudioAuthoring`
 * for the host relay. It holds the host's catalog and contract, the provider plans it may know
 * (the control plane also supplies offered plans and fixtures per conversation, ADR-0033), and
 * runs each admitted turn as a bounded tool loop (`tool-loop.ts`), or with
 * `mode: "single-shot"` through the single-shot path (`turn.ts`), whose draft is one
 * `replacePlan` batch. Applied batches are reported as they happen (provisional; the relay
 * streams them). It also applies direct edits and undos without a model call, re-applies a turn
 * whose save lost compare-and-set onto the newer draft, starts new features from a blank plan,
 * and prepares the build input of a saved draft (`candidate.ts`, ADR-0024). It decides nothing
 * about identity or scope (the relay and the control plane do) and never publishes or approves.
 */

import { digestJson, validateValue } from '@eachform/protocol';
import type { CapabilityCatalog } from '@eachform/protocol';
import type {
  AuthoringConversation,
  AuthoringResponse,
  AuthoringStreamEvent,
  AuthoringTurnRecord,
  StudioAuthoring,
} from '@eachform/server/studio';

import type { AuthoringAdapter, ConversationLine } from './adapter.ts';
import { buildBrief } from './brief.ts';
import type { Brief } from './brief.ts';
import { prepareCandidate } from './candidate.ts';
import { createEnginePlans } from './engine-plans.ts';
import type { TurnStart } from './engine-plans.ts';
import { editSave, modelSave, rebaseSave } from './engine-turns.ts';
import { conversationView } from './engine-view.ts';
import { jsonObject } from './json.ts';
import { refusal } from './loop.ts';
import { applyOps } from './ops/apply.ts';
import { OPS_VERSION } from './ops/types.ts';
import { lowerPlan } from './plan/lower.ts';
import { previewOf } from './preview.ts';
import { SYSTEM_PROMPT } from './prompt.ts';
import { DEFAULT_TENANT_WORDS } from './tenant-text.ts';
import type { TenantWords } from './tenant-text.ts';
import { catalogTools } from './tool-catalog.ts';
import { runToolLoop } from './tool-loop.ts';
import { buildToolBrief, TOOL_SYSTEM_PROMPT } from './tool-prompt.ts';
import { turnView } from './turn-records.ts';
import { runTurn } from './turn.ts';
import type { TurnOutcome } from './turn.ts';

/** Earlier messages the adapter sees (the brief carries the current draft itself). */
const MAX_CONVERSATION_LINES = 40;

export interface AuthoringEngineOptions {
  readonly catalog: unknown;
  readonly contract: unknown;
  /**
   * Provider plans the engine knows (installed revisions it may refine). Optional: the control
   * plane supplies a provider base's offered plan with the conversation (ADR-0033).
   */
  readonly plans?: readonly unknown[];
  /**
   * Synthetic preview fixtures (`fixtures: 1`), one per feature. Optional: the control plane
   * supplies a conversation's fixtures; these are used when it does not.
   */
  readonly fixtures?: readonly unknown[];
  readonly adapter: AuthoringAdapter;
  /**
   * `tools` (the default when the adapter has `step`): a bounded tool loop that edits the draft
   * with operation batches. `single-shot`: one whole plan per attempt (ADR-0023's path).
   */
  readonly mode?: 'tools' | 'single-shot';
  readonly maxRepairs?: number;
  readonly maxToolCalls?: number;
  /**
   * The host's product name (`FieldOps`), for what Studio tells the administrator when it can't
   * use a change ("Ask FieldOps to add this rule"). Defaults to "your provider".
   */
  readonly provider?: string;
  /** Turn facts for operators (codes, counts and digests only; never messages or plans). */
  readonly log?: (event: string, fields: Readonly<Record<string, string | number>>) => void;
}

/** Creates the engine. Throws when the catalog, contract, a plan or a fixture is invalid. */
export function createAuthoringEngine(options: AuthoringEngineOptions): StudioAuthoring {
  validateValue('capability-catalog', options.catalog);
  validateValue('contract-bundle', options.contract);
  const catalog: CapabilityCatalog = options.catalog;
  const contract = options.contract;
  const words: TenantWords =
    options.provider === undefined ? DEFAULT_TENANT_WORDS : { provider: options.provider };
  const plans = createEnginePlans({
    catalog,
    contract,
    plans: options.plans ?? [],
    fixtures: options.fixtures ?? [],
    words,
  });
  const { pins } = plans;
  const context = { catalog, contract, plans, words };
  const tools = catalogTools(catalog);
  const declaredRoles = new Set(Object.keys(catalog.roles ?? {}));
  const permissionText = (name: string): string | null =>
    contract.permissions[name]?.description ?? null;
  const mode = options.mode ?? (options.adapter.step ? 'tools' : 'single-shot');
  /**
   * Host slots a draft may put a panel in ("Add something here"): the authorable slots, except
   * replaceable regions (they take a layout, ADR-0031) and menus (they take a profile, ADR-0041).
   */
  const places = Object.values(catalog.capabilities)
    .flatMap((capability) =>
      capability?.kind === 'slot' &&
      capability.authorable &&
      capability.menu === undefined &&
      !capability.relationships.some((edge) => edge.type === 'places')
        ? [capability.name]
        : [],
    )
    .toSorted();

  /** A provisional draft as a stream event (its preview with the conversation's fixtures). */
  function opsEvent(
    conversation: AuthoringConversation,
    changes: readonly string[],
    plan: Parameters<typeof lowerPlan>[0],
  ): AuthoringStreamEvent {
    let preview = null;
    try {
      preview = jsonObject(
        previewOf(lowerPlan(plan, catalog), plans.fixturesFor(conversation), plan),
      );
    } catch {
      preview = null;
    }
    return { kind: 'ops', lines: [...changes], planDigest: digestJson(plan), preview };
  }

  async function toolTurn(
    conversation: AuthoringConversation,
    start: TurnStart,
    message: string,
    signal: AbortSignal,
    emit: (event: AuthoringStreamEvent) => void,
    place?: string,
  ): Promise<{ outcome: TurnOutcome; brief: Brief }> {
    const brief = buildToolBrief({
      catalog,
      pins,
      draft: { kind: start.kind, plan: start.plan },
      published: start.published,
      fixtures: plans.fixturesFor(conversation),
      ...(place === undefined ? {} : { place }),
    });
    const outcome = await runToolLoop({
      adapter: options.adapter,
      system: TOOL_SYSTEM_PROMPT,
      brief,
      conversation: lines(conversation.turns),
      message,
      context: { catalog, contract, tools, declaredRoles },
      start: start.plan,
      published: start.published,
      evaluate: plans.evaluate(conversation.feature),
      signal,
      ...(options.maxToolCalls === undefined ? {} : { maxCalls: options.maxToolCalls }),
      onApplied: (applied) => emit(opsEvent(conversation, applied.lines, applied.plan)),
      onStatus: (text) => emit({ kind: 'status', text }),
    });
    return { outcome, brief };
  }

  async function singleShotTurn(
    conversation: AuthoringConversation,
    start: TurnStart,
    message: string,
    signal: AbortSignal,
    emit: (event: AuthoringStreamEvent) => void,
  ): Promise<{ outcome: TurnOutcome; brief: Brief }> {
    const placeholder = `sha256:${'0'.repeat(64)}`;
    const brief = buildBrief({
      catalog,
      catalogDigest: pins.catalog,
      contractDigest: pins.contract,
      base:
        start.kind === 'previous draft' && conversation.draft
          ? {
              kind: 'draft',
              feature: conversation.feature,
              conversation: conversation.id,
              version: conversation.draft.version,
              planDigest: conversation.draft.planDigest,
              plan: start.plan,
            }
          : {
              kind: 'installed',
              feature: conversation.feature,
              version: start.blank ? start.plan.feature.version : conversation.base.version,
              artifactDigest: start.blank ? placeholder : conversation.base.artifactDigest,
              manifestDigest: start.blank ? placeholder : conversation.base.manifestDigest,
              plan: start.plan,
            },
      fixtures: plans.fixturesFor(conversation),
    });
    emit({ kind: 'status', text: 'Drafting the change…' });
    const outcome = await runTurn({
      adapter: options.adapter,
      system: SYSTEM_PROMPT,
      brief,
      conversation: lines(conversation.turns),
      message,
      declaredRoles,
      evaluate: plans.evaluate(conversation.feature),
      signal,
      ...(options.maxRepairs === undefined ? {} : { maxRepairs: options.maxRepairs }),
    });
    const checked =
      outcome.kind === 'draft'
        ? plans.evaluate(conversation.feature)(outcome.draft.plan).checked
        : undefined;
    if (outcome.kind !== 'draft' || !checked) return { outcome, brief };
    // The single-shot draft is one whole-plan replacement (ADR-0029), with its changelog.
    const ops = [{ op: 'replacePlan' as const, plan: checked }];
    const applied = applyOps(start.plan, ops, { catalog, contract, published: start.published });
    const changes = applied.ok ? applied.changelog.map((line) => line.text) : [];
    if (applied.ok) emit(opsEvent(conversation, changes, applied.plan));
    return {
      outcome: { ...outcome, batches: [{ opsVersion: OPS_VERSION, ops }], changes },
      brief,
    };
  }

  return {
    pins,

    view: (conversation) => conversationView(conversation, plans, catalog, permissionText, words),

    prepareCandidate({ conversation, draftVersion }) {
      const begun = plans.startOf(conversation);
      const blank = conversation.start === 'blank';
      const stale = blank
        ? refusal(conversation, conversation.version, undefined, { edit: true })
        : undefined;
      const result = stale
        ? { kind: 'refuse' as const, refusal: stale }
        : prepareCandidate({
            conversation,
            draftVersion,
            pins,
            baseRefusal: begun.ok ? undefined : begun.refusal,
            evaluate: plans.evaluate(conversation.feature),
            fixtures: plans.fixturesFor(conversation),
            blank,
            words,
          });
      options.log?.('studio.authoring.candidate', {
        outcome: result.kind === 'build' ? 'build' : result.refusal.code,
        draft: draftVersion,
      });
      return result;
    },

    places,

    async respond({ conversation, message, expectedVersion, place, signal, onEvent }) {
      const begun = plans.startOf(conversation);
      const refused = refusal(conversation, expectedVersion, begun.ok ? undefined : begun.refusal);
      if (refused || !begun.ok) {
        const found = refused ?? (begun.ok ? undefined : begun.refusal);
        options.log?.('studio.authoring.refused', { code: found?.code ?? 'base_unknown' });
        return {
          kind: 'refuse',
          refusal: found ?? { code: 'base_unknown', message: 'Unknown base.' },
        } satisfies AuthoringResponse;
      }
      const emit = (event: AuthoringStreamEvent): void => {
        try {
          onEvent?.(event);
        } catch {
          // A listener's failure never changes the turn.
        }
      };
      // Only a place the catalog offers; the single-shot mode has no place in its brief.
      const placed = place !== undefined && places.includes(place) ? place : undefined;
      const { outcome, brief } =
        mode === 'tools'
          ? await toolTurn(conversation, begun.start, message, signal, emit, placed)
          : await singleShotTurn(conversation, begun.start, message, signal, emit);
      options.log?.('studio.authoring.turn', {
        outcome: outcome.kind,
        mode,
        attempts: 'attempts' in outcome ? outcome.attempts : 1,
        ...(outcome.kind === 'draft' && outcome.toolCalls !== undefined
          ? { toolCalls: outcome.toolCalls }
          : {}),
        brief: brief.digest,
      });
      return modelSave(context, conversation, begun.start, message, outcome, brief.digest);
    },

    edit({ conversation, expectedVersion, edit }) {
      const begun = plans.startOf(conversation);
      const refused = refusal(conversation, expectedVersion, begun.ok ? undefined : begun.refusal, {
        edit: true,
      });
      if (refused || !begun.ok) {
        return {
          kind: 'refuse',
          refusal:
            refused ??
            (begun.ok ? { code: 'base_unknown', message: 'Unknown base.' } : begun.refusal),
        };
      }
      const result = editSave(context, conversation, begun.start, expectedVersion, edit);
      options.log?.('studio.authoring.edit', {
        outcome: result.kind === 'save' ? 'saved' : result.refusal.code,
      });
      return result;
    },

    rebase({ conversation, save }) {
      const begun = plans.startOf(conversation);
      const refused = refusal(
        conversation,
        conversation.version,
        begun.ok ? undefined : begun.refusal,
        {
          edit: true,
        },
      );
      if (refused || !begun.ok) {
        return {
          kind: 'refuse',
          refusal:
            refused ??
            (begun.ok ? { code: 'base_unknown', message: 'Unknown base.' } : begun.refusal),
        };
      }
      const result = rebaseSave(context, conversation, begun.start, save);
      options.log?.('studio.authoring.rebase', {
        outcome: result.kind === 'save' ? 'saved' : result.refusal.code,
      });
      return result;
    },
  };
}

/** The conversation as plain lines for the adapter (most recent ones). */
function lines(turns: readonly AuthoringTurnRecord[]): ConversationLine[] {
  return turns.slice(-MAX_CONVERSATION_LINES).map((turn) => {
    // The model reads what it was told in its own terms: a refusal's stored explanation.
    const text =
      turn.kind === 'invalid' && typeof turn.body['explanation'] === 'string'
        ? turn.body['explanation']
        : turnView(turn).text;
    return {
      from: turn.author,
      text: turn.kind === 'edit' ? `(edited the draft directly in the preview) ${text}` : text,
    };
  });
}
