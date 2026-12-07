/**
 * What the engine knows about a conversation's plans (ADR-0023, ADR-0025, ADR-0033): the checker
 * and lowering pinned to the engine's catalog and contract, the base plan (a provider plan the host
 * committed or the provider offered, or a Studio-published plan), the preview fixtures the control
 * plane supplied (else the host's own), and where a turn starts: a new feature's blank plan or
 * last draft, or an installed revision's plan or the conversation's last valid draft.
 */

import { digestJson } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import type { AuthoringConversation, StudioRefusal } from '@eachform/server/studio';

import { createBaseResolver } from './base.ts';
import type { KnownBase } from './base.ts';
import { parsePreviewFixtures } from './fixtures.ts';
import type { PreviewFixtures } from './fixtures.ts';
import { blankPlan } from './ops/blank.ts';
import { normalizePlan } from './ops/normalize.ts';
import { checkPlan } from './plan/check.ts';
import type { PlanDiagnostic } from './plan/check.ts';
import { lowerPlan } from './plan/lower.ts';
import type { LoweredBundle } from './plan/lower.ts';
import { sampleFixtures } from './sample-fixtures.ts';
import type { TenantWords } from './tenant-text.ts';
import type { Evaluation } from './turn.ts';

export type Evaluator = (
  plan: Readonly<Record<string, unknown>> | FeaturePlan,
) => Evaluation & { lowered?: LoweredBundle; checked?: FeaturePlan };

/** Where a turn starts. */
export interface TurnStart {
  /** `new feature` (ADR-0033), `installed revision` or `previous draft`. */
  readonly kind: 'new feature' | 'installed revision' | 'previous draft';
  /** The plan the turn changes (normalized). */
  readonly plan: FeaturePlan;
  /** Whether `plan` is a new feature's blank plan (not a valid plan by itself). */
  readonly blank: boolean;
  /** The published revision whose records storage changes must keep, or `null`. */
  readonly published: FeaturePlan | null;
  /** The installed base (`null` for a new feature). */
  readonly base: KnownBase | null;
}

export type StartResolution =
  | { readonly ok: true; readonly start: TurnStart }
  | { readonly ok: false; readonly refusal: StudioRefusal };

export interface EnginePlans {
  readonly pins: { readonly catalog: string; readonly contract: string };
  readonly evaluate: (feature: string) => Evaluator;
  readonly fixturesFor: (conversation: AuthoringConversation) => PreviewFixtures | undefined;
  readonly startOf: (conversation: AuthoringConversation) => StartResolution;
  /** The conversation's saved draft as a checked plan, if it still checks. */
  readonly savedDraft: (conversation: AuthoringConversation) => FeaturePlan | undefined;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isError = (diagnostic: PlanDiagnostic) => diagnostic.severity === 'error';

export function createEnginePlans(options: {
  readonly catalog: CapabilityCatalog;
  readonly contract: unknown;
  readonly plans: readonly unknown[];
  readonly fixtures: readonly unknown[];
  /** The host's name in what the administrator reads. */
  readonly words: TenantWords;
}): EnginePlans {
  const { catalog, contract } = options;
  const pins = { catalog: digestJson(catalog), contract: digestJson(contract) };
  const providerPlans = new Map<string, KnownBase>();
  for (const value of options.plans) {
    const check = checkPlan({ plan: value, catalog, contract });
    if (!check.ok || !check.plan) {
      throw new TypeError(`authoring: a base plan does not check: ${check.diagnostics[0]?.code}`);
    }
    if (Object.keys(check.plan.pages).length === 0) continue; // guard plans: not refined here
    const lowered = lowerPlan(check.plan, catalog);
    providerPlans.set(lowered.manifestDigest, { plan: check.plan, lowered });
  }
  const resolveBase = createBaseResolver({
    catalog,
    contract,
    pins,
    providerPlans,
    words: options.words,
  });
  const committed = new Map<string, PreviewFixtures>();
  for (const value of options.fixtures) {
    const parsed = parsePreviewFixtures(value);
    committed.set(parsed.feature, parsed);
  }

  /** A stored or proposed plan, normalized to the conversation's pins and feature, then checked. */
  const evaluate =
    (feature: string): Evaluator =>
    (proposed) => {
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
      // A Studio build lowers pages only (`lowerPlan`): a guard would be dropped from the
      // revision while the draft says it blocks. Refuse it until Studio builds guards (fail closed).
      if (check.plan && Object.keys(check.plan.guards ?? {}).length > 0) {
        diagnostics.push({
          code: 'authoring.guards_unavailable',
          severity: 'error',
          pointer: '/guards',
          message: 'Studio cannot build completion rules (guards) yet',
          alternative: 'Leave guards out; the provider adds completion rules to its own features.',
        });
      }
      if (!check.ok || !check.plan || id !== feature || diagnostics.some(isError)) {
        return { ok: false, diagnostics };
      }
      const lowered = lowerPlan(check.plan, catalog);
      return {
        ok: true,
        lowered,
        checked: check.plan,
        draft: {
          plan,
          planDigest: digestJson(plan),
          manifestDigest: lowered.manifestDigest,
          warnings: diagnostics.filter((diagnostic) => diagnostic.severity === 'warning'),
        },
      };
    };

  /**
   * The supplied fixtures of the conversation's feature, else the host's committed ones; a new
   * feature with neither takes the committed fixtures' sample people and page context.
   */
  function fixturesFor(conversation: AuthoringConversation): PreviewFixtures | undefined {
    const supplied = conversation.fixtures;
    if (isRecord(supplied)) {
      try {
        const parsed = parsePreviewFixtures(
          typeof supplied['description'] === 'string' ? supplied : { ...supplied, description: '' },
        );
        if (parsed.feature === conversation.feature) return parsed;
      } catch {
        // Supplied fixtures that do not parse: the committed ones decide (fail closed).
      }
    }
    const own = committed.get(conversation.feature);
    if (own || conversation.start !== 'blank') return own;
    return sampleFixtures(conversation.feature, committed.values());
  }

  function savedDraft(conversation: AuthoringConversation): FeaturePlan | undefined {
    const draft = conversation.draft;
    if (!draft) return undefined;
    const evaluation = evaluate(conversation.feature)(draft.plan);
    return evaluation.ok && evaluation.checked ? normalizePlan(evaluation.checked) : undefined;
  }

  function startOf(conversation: AuthoringConversation): StartResolution {
    const draft = savedDraft(conversation);
    if (conversation.start === 'blank') {
      const name = conversation.name?.trim();
      const blank = blankPlan(conversation.feature, pins);
      return {
        ok: true,
        start: {
          kind: draft ? 'previous draft' : 'new feature',
          plan:
            draft ??
            (name ? { ...blank, feature: { ...blank.feature, description: name } } : blank),
          blank: draft === undefined,
          published: null,
          base: null,
        },
      };
    }
    const resolved = resolveBase(conversation);
    if (!resolved.ok) return resolved;
    const base = resolved.base;
    return {
      ok: true,
      start: {
        kind: draft ? 'previous draft' : 'installed revision',
        plan: draft ?? normalizePlan(base.plan),
        blank: false,
        published: base.plan,
        base,
      },
    };
  }

  return { pins, evaluate, fixturesFor, startOf, savedDraft };
}
