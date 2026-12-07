/**
 * The base plan a Studio conversation refines (ADR-0025). A provider revision is matched to one of
 * the host's own plans by the manifest digest its lowering produces (ADR-0023). A revision the
 * tenant published from an earlier Studio conversation comes from the control plane with the saved
 * plan its build was made from (selected there by the installed artifact and checked against the
 * recorded lineage), and the engine trusts it only after it
 *
 * 1. has the recorded plan digest (canonical JSON),
 * 2. is pinned to the engine's catalog and contract (and the conversation's),
 * 3. passes the plan checker as a plan of the conversation's feature, and
 * 4. lowers, here, to the installed artifact's manifest digest, which is the recorded one.
 *
 * Anything else refuses with a reason; nothing is rebased or rebuilt automatically. Also: how the
 * installation changed, in words, for stale-base refusals.
 */

import { digestJson } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import type {
  AuthoringBase,
  AuthoringConversation,
  AuthoringInstalled,
  StudioRefusal,
} from '@eachform/server/studio';

import { featureLabel } from './feature-label.ts';
import { checkPlan } from './plan/check.ts';
import { lowerPlan } from './plan/lower.ts';
import type { LoweredBundle } from './plan/lower.ts';
import type { TenantWords } from './tenant-text.ts';

/** A base plan the engine may refine, with its lowering. */
export interface KnownBase {
  readonly plan: FeaturePlan;
  readonly lowered: LoweredBundle;
}

export type BaseResolution =
  | { readonly ok: true; readonly base: KnownBase }
  | { readonly ok: false; readonly refusal: StudioRefusal };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Checked lowerings of Studio-published plans this engine has seen, by plan digest. */
const MAX_CACHED = 64;

const CHANGE: Readonly<Record<AuthoringInstalled['cause'], string>> = {
  published: 'was published',
  restored: 'was restored',
  provider_restored: 'was restored by your provider',
  provider_disabled: 'was turned off by your provider',
  provider_installed: 'was installed by your provider',
};

const refuse = (code: string, message: string): BaseResolution => ({
  ok: false,
  refusal: { code, message },
});

/** `1.1.0 (your Studio draft 2)` or `1.0.0`. */
export function baseLabel(base: AuthoringBase): string {
  return base.origin.kind === 'studio_draft'
    ? `${base.version} (your Studio draft ${base.origin.draftVersion})`
    : base.version;
}

/** What the installation is now, as a clause ("revision 1.2.0 (your Studio draft 1) was published"). */
export function describeChange(installed: AuthoringInstalled | null): string {
  if (installed === null) return 'it is no longer installed';
  const revision = `revision ${installed.version}${installed.origin.kind === 'studio_draft' ? ` (your Studio draft ${installed.origin.draftVersion})` : ''}`;
  return `${revision} ${CHANGE[installed.cause]}`;
}

export interface BaseResolverOptions {
  readonly catalog: CapabilityCatalog;
  readonly contract: unknown;
  readonly pins: { readonly catalog: string; readonly contract: string };
  /** The host's provider plans with pages, by the manifest digest of their lowering. */
  readonly providerPlans: ReadonlyMap<string, KnownBase>;
  /** The host's name in what the administrator reads. */
  readonly words: TenantWords;
}

/** Resolves (and verifies) the base plan of a conversation. */
export function createBaseResolver(
  options: BaseResolverOptions,
): (conversation: AuthoringConversation) => BaseResolution {
  const { catalog, contract, pins, providerPlans } = options;
  const { provider } = options.words;
  const checked = new Map<string, KnownBase | string>();

  /** The checked lowering of a plan with this digest, or what is wrong with it. */
  function lowered(plan: Readonly<Record<string, unknown>>, planDigest: string, feature: string) {
    const cached = checked.get(planDigest);
    if (cached !== undefined) return cached;
    const check = checkPlan({ plan, catalog, contract });
    let result: KnownBase | string;
    if (!check.ok || !check.plan) result = 'it no longer passes the plan checks';
    else if (check.plan.feature.id !== feature) result = 'it is a plan of another feature';
    else result = { plan: check.plan, lowered: lowerPlan(check.plan, catalog) };
    if (checked.size >= MAX_CACHED) checked.clear();
    checked.set(planDigest, result);
    return result;
  }

  return (conversation) => {
    const { base, feature } = conversation;
    const named = featureLabel(conversation);
    if (base.origin.kind === 'provider') {
      const known = providerPlans.get(base.manifestDigest);
      if (known) return { ok: true, base: known };
      // The plan the provider's offer carried (ADR-0033): used only once it checks here and
      // lowers to the installed revision's manifest.
      const offered =
        base.plan === null ? undefined : lowered(base.plan, digestJson(base.plan), feature);
      return offered !== undefined &&
        typeof offered !== 'string' &&
        offered.lowered.manifestDigest === base.manifestDigest
        ? { ok: true, base: offered }
        : refuse(
            'base_unknown',
            `Studio cannot refine revision ${base.version} of ${named}: its feature plan is not available to Studio. Ask ${provider} to make it available.`,
          );
    }
    const { origin } = base;
    if (base.problem) return { ok: false, refusal: base.problem };
    const label = baseLabel(base);
    const mismatch = (what: string) =>
      refuse(
        'base_mismatch',
        `Studio cannot refine revision ${label} of ${named}: the saved plan of your Studio draft ${origin.draftVersion} does not match the installed build (${what}). Nothing was changed and your installed revision keeps running. Studio does not rebuild or move a revision by itself; ask ${provider} to check it.`,
      );
    if (base.plan === null) {
      return refuse(
        'base_missing',
        `Studio cannot refine revision ${label} of ${named}: the saved plan of your Studio draft ${origin.draftVersion} is not on record. Nothing was changed and your installed revision keeps running. Restore a revision ${provider} published, or ask ${provider} to publish this change as a revision, then start a new conversation.`,
      );
    }
    if (digestJson(base.plan) !== origin.planDigest) return mismatch('plan digest');
    const planPins = base.plan['pins'];
    const pinned = isRecord(planPins) ? planPins : {};
    if (
      pinned['catalog'] !== pins.catalog ||
      pinned['contract'] !== pins.contract ||
      conversation.pins.catalog !== pins.catalog ||
      conversation.pins.contract !== pins.contract
    ) {
      return refuse(
        'base_pins_changed',
        `Revision ${label} of ${named} was written for an earlier version of what ${provider} offers features, so Studio cannot refine it as it is. Nothing was changed and it keeps running. Ask ${provider} for a revision of the current version, or restore one, then start a new conversation.`,
      );
    }
    const known = lowered(base.plan, origin.planDigest, feature);
    if (typeof known === 'string') return mismatch(known);
    if (
      known.lowered.manifestDigest !== base.manifestDigest ||
      known.lowered.manifestDigest !== origin.manifestDigest
    ) {
      return mismatch('manifest digest');
    }
    return { ok: true, base: known };
  };
}
