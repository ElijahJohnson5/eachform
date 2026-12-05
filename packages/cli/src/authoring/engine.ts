/**
 * The Studio authoring engine (ADR-0023): implements the server SDK's `StudioAuthoring` for the
 * host relay. It holds the host's catalog and contract, the provider plans Studio may refine
 * (matched to an installation by the manifest digest their lowering produces) and the synthetic
 * preview fixtures, and runs each admitted turn through the adapter, the result parser and the
 * plan checker. A revision published from an earlier Studio conversation is refined from the
 * saved plan the control plane returns with it, once verified and re-lowered here (`base.ts`,
 * ADR-0025). It also prepares the build input of a saved draft (`candidate.ts`, ADR-0024). It
 * decides nothing about identity or scope (the relay and the control plane do) and never
 * publishes or approves.
 */

import { digestJson, validateValue } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import type {
  AuthoringConversation,
  AuthoringResponse,
  AuthoringTurnRecord,
  StudioAuthoring,
} from '@eachform/server/studio';

import { checkPlan } from '../plan/check.ts';
import type { PlanDiagnostic } from '../plan/check.ts';
import { lowerPlan } from '../plan/lower.ts';
import type { LoweredBundle } from '../plan/lower.ts';
import type { AuthoringAdapter, ConversationLine } from './adapter.ts';
import { createBaseResolver } from './base.ts';
import type { KnownBase } from './base.ts';
import { buildBrief } from './brief.ts';
import type { BriefBase } from './brief.ts';
import { prepareCandidate } from './candidate.ts';
import { parsePreviewFixtures } from './fixtures.ts';
import type { PreviewFixtures } from './fixtures.ts';
import { nextPhase, refusal } from './loop.ts';
import { previewOf } from './preview.ts';
import { SYSTEM_PROMPT } from './prompt.ts';
import { changesOf, reviewOf } from './review.ts';
import { outcomeBody, turnView } from './turn-records.ts';
import { runTurn } from './turn.ts';
import type { Evaluation, TurnOutcome } from './turn.ts';

/** Earlier messages the adapter sees (the brief carries the current draft itself). */
const MAX_CONVERSATION_LINES = 40;

export interface AuthoringEngineOptions {
  readonly catalog: unknown;
  readonly contract: unknown;
  /** Provider plans of the features Studio may refine (their installed revisions). */
  readonly plans: readonly unknown[];
  /** Synthetic preview fixtures (`fixtures: 1`), one per feature. */
  readonly fixtures: readonly unknown[];
  readonly adapter: AuthoringAdapter;
  readonly maxRepairs?: number;
  /** Turn facts for operators (codes, counts and digests only; never messages or plans). */
  readonly log?: (event: string, fields: Readonly<Record<string, string | number>>) => void;
}

/** A stored or proposed plan, normalized to the conversation's pins and feature, then checked. */
function evaluator(
  catalog: unknown,
  contract: unknown,
  pins: { readonly catalog: string; readonly contract: string },
  feature: string,
): (plan: Readonly<Record<string, unknown>>) => Evaluation & { lowered?: LoweredBundle } {
  return (proposed) => {
    const plan = { ...proposed, pins: { catalog: pins.catalog, contract: pins.contract } };
    const check = checkPlan({ plan, catalog, contract });
    const diagnostics: PlanDiagnostic[] = [...check.diagnostics];
    const id = check.plan?.feature.id;
    if (check.plan && id !== feature) {
      diagnostics.push({
        code: 'authoring.feature_changed',
        severity: 'error',
        pointer: '/feature/id',
        message: `a draft refines \`${feature}\`, not \`${String(id)}\``,
        alternative: `Keep feature.id \`${feature}\`.`,
      });
    }
    if (!check.ok || !check.plan || id !== feature) return { ok: false, diagnostics };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checkPlan validated it
    const lowered = lowerPlan(check.plan, catalog as CapabilityCatalog);
    return {
      ok: true,
      lowered,
      draft: {
        plan,
        planDigest: digestJson(plan),
        manifestDigest: lowered.manifestDigest,
        warnings: diagnostics.filter((diagnostic) => diagnostic.severity === 'warning'),
      },
    };
  };
}

/** Creates the engine. Throws when the catalog, contract, a plan or a fixture is invalid. */
export function createAuthoringEngine(options: AuthoringEngineOptions): StudioAuthoring {
  validateValue('capability-catalog', options.catalog);
  validateValue('contract-bundle', options.contract);
  const catalog = options.catalog;
  const contract = options.contract;
  const pins = { catalog: digestJson(catalog), contract: digestJson(contract) };
  const providerPlans = new Map<string, KnownBase>();
  for (const value of options.plans) {
    const check = checkPlan({ plan: value, catalog, contract: contract });
    if (!check.ok || !check.plan) {
      throw new TypeError(`authoring: a base plan does not check: ${check.diagnostics[0]?.code}`);
    }
    if (Object.keys(check.plan.pages).length === 0) continue; // guard plans: not refined here
    const lowered = lowerPlan(check.plan, catalog);
    providerPlans.set(lowered.manifestDigest, { plan: check.plan, lowered });
  }
  const resolveBase = createBaseResolver({ catalog, contract, pins, providerPlans });
  const baseRefusalOf = (conversation: AuthoringConversation) => {
    const resolved = resolveBase(conversation);
    return resolved.ok ? undefined : resolved.refusal;
  };
  const fixtures = new Map<string, PreviewFixtures>();
  for (const value of options.fixtures) {
    const parsed = parsePreviewFixtures(value);
    fixtures.set(parsed.feature, parsed);
  }
  const declaredRoles = new Set(Object.keys(catalog.roles ?? {}));
  const permissionText = (name: string): string | null =>
    contract.permissions[name]?.description ?? null;

  /** The base a turn refines: the last valid draft when it still checks, else the installed plan. */
  function baseFor(conversation: AuthoringConversation, base: KnownBase): BriefBase {
    const evaluate = evaluator(catalog, contract, pins, conversation.feature);
    const draft = conversation.draft;
    if (draft && evaluate(draft.plan).ok) {
      return {
        kind: 'draft',
        feature: conversation.feature,
        conversation: conversation.id,
        version: draft.version,
        planDigest: draft.planDigest,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- it just checked
        plan: draft.plan as unknown as FeaturePlan,
      };
    }
    return {
      kind: 'installed',
      feature: conversation.feature,
      version: conversation.base.version,
      artifactDigest: conversation.base.artifactDigest,
      manifestDigest: conversation.base.manifestDigest,
      plan: base.plan,
    };
  }

  return {
    pins,

    view(conversation) {
      const resolved = resolveBase(conversation);
      const base = resolved.ok ? resolved.base : undefined;
      const admitted = refusal(
        conversation,
        conversation.version,
        resolved.ok ? undefined : resolved.refusal,
      );
      const notice =
        admitted && admitted.code !== 'stale_draft' && admitted.code !== 'turn_limit'
          ? admitted.message
          : null;
      let draft = null;
      let draftNotice: string | null = null;
      if (conversation.draft && base) {
        const evaluation = evaluator(
          catalog,
          contract,
          pins,
          conversation.feature,
        )(conversation.draft.plan);
        if (evaluation.ok && evaluation.lowered) {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked above
          const plan = evaluation.draft.plan as unknown as FeaturePlan;
          draft = {
            version: conversation.draft.version,
            planDigest: conversation.draft.planDigest,
            manifestDigest: evaluation.draft.manifestDigest,
            briefDigest: conversation.draft.briefDigest,
            preview: previewOf(evaluation.lowered, fixtures.get(conversation.feature)),
            review: reviewOf(plan, permissionText),
            changes: changesOf(base.plan, plan),
            warnings: evaluation.draft.warnings.map((warning) => warning.message),
          };
        } else {
          draftNotice =
            'The saved draft no longer passes the checks of the current catalog, so it is not shown.';
        }
      }
      return JSON.parse(
        JSON.stringify({
          conversation: {
            id: conversation.id,
            feature: conversation.feature,
            version: conversation.version,
            state: conversation.state,
            base: baseView(conversation),
            current: conversation.installed?.artifactDigest === conversation.base.artifactDigest,
            turnsLeft: Math.max(0, conversation.maxAuthorTurns - conversation.authorTurns),
            pins: conversation.pins,
          },
          notice: notice ?? draftNotice,
          turns: conversation.turns.map(turnView),
          installed: base
            ? {
                version: conversation.base.version,
                preview: previewOf(base.lowered, fixtures.get(conversation.feature)),
              }
            : null,
          draft,
          candidates: conversation.candidates,
        }),
      );
    },

    prepareCandidate({ conversation, draftVersion }) {
      const result = prepareCandidate({
        conversation,
        draftVersion,
        pins,
        baseRefusal: baseRefusalOf(conversation),
        evaluate: evaluator(catalog, contract, pins, conversation.feature),
        fixtures: fixtures.get(conversation.feature),
      });
      options.log?.('studio.authoring.candidate', {
        outcome: result.kind === 'build' ? 'build' : result.refusal.code,
        draft: draftVersion,
      });
      return result;
    },

    async respond({ conversation, message, expectedVersion, signal }): Promise<AuthoringResponse> {
      const resolved = resolveBase(conversation);
      const base = resolved.ok ? resolved.base : undefined;
      const refused = refusal(
        conversation,
        expectedVersion,
        resolved.ok ? undefined : resolved.refusal,
      );
      if (refused || !base) {
        options.log?.('studio.authoring.refused', { code: refused?.code ?? 'base_unknown' });
        return {
          kind: 'refuse',
          refusal: refused ?? { code: 'base_unknown', message: 'Unknown base.' },
        };
      }
      const brief = buildBrief({
        catalog,
        catalogDigest: pins.catalog,
        contractDigest: pins.contract,
        base: baseFor(conversation, base),
        fixtures: fixtures.get(conversation.feature),
      });
      const evaluate = evaluator(catalog, contract, pins, conversation.feature);
      const outcome: TurnOutcome = await runTurn({
        adapter: options.adapter,
        system: SYSTEM_PROMPT,
        brief,
        conversation: lines(conversation.turns),
        message,
        declaredRoles,
        evaluate,
        signal,
        ...(options.maxRepairs === undefined ? {} : { maxRepairs: options.maxRepairs }),
      });
      options.log?.('studio.authoring.turn', {
        outcome: outcome.kind,
        attempts: 'attempts' in outcome ? outcome.attempts : 1,
        brief: brief.digest,
      });
      return {
        kind: 'save',
        save: {
          expectedVersion: conversation.version,
          baseArtifactDigest: conversation.base.artifactDigest,
          state: nextPhase(outcome.kind, conversation.draft !== null),
          message: { text: message },
          reply: { kind: outcome.kind, body: outcomeBody(outcome) },
          draft:
            outcome.kind === 'draft'
              ? {
                  plan: JSON.parse(JSON.stringify(outcome.draft.plan)),
                  planDigest: outcome.draft.planDigest,
                  manifestDigest: outcome.draft.manifestDigest,
                  briefDigest: brief.digest,
                }
              : null,
        },
      };
    },
  };
}

/**
 * The base as the browser sees it: the revision, since when, and where it came from (never the
 * plan itself).
 */
function baseView(conversation: AuthoringConversation) {
  const { version, artifactDigest, manifestDigest, installedAt, origin } = conversation.base;
  return { version, artifactDigest, manifestDigest, installedAt, origin };
}

/** The conversation as plain lines for the adapter (most recent ones). */
function lines(turns: readonly AuthoringTurnRecord[]): ConversationLine[] {
  return turns.slice(-MAX_CONVERSATION_LINES).map((turn) => ({
    from: turn.author,
    text: turnView(turn).text,
  }));
}
