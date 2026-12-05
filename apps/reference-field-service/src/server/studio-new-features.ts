import {
  buildBrief,
  createAuthoringEngine,
  nextPhase,
  refusal,
  runTurn,
  SYSTEM_PROMPT,
} from '@eachform/authoring';
import type { AuthoringAdapter } from '@eachform/authoring';
import { blankPlan } from '@eachform/authoring/ops';
import { checkPlan, lowerPlan } from '@eachform/authoring/plan';
import { digestJson } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import type {
  AuthoringConversation,
  AuthoringResponse,
  StudioAuthoring,
} from '@eachform/server/studio';

import { outcomeBody, turnText } from './studio-turn-records.ts';

/*
 * TENTATIVE SHIM (ADR-0033), to be deleted when `@eachform/authoring` starts new features itself
 * (E3-b). The engine only refines a known base plan, and an empty plan does not check
 * (`plan.empty`), so a conversation that starts from nothing cannot go through it unchanged. This
 * wraps it, without touching it:
 *
 * - Every conversation gets an engine fed with what the control plane supplied (the conversation's
 *   preview fixtures and, for a provider base, the plan its offer carried), falling back to the
 *   plans and fixtures committed here.
 * - A new feature's conversation (`start: "blank"`) with a draft that still checks is handed to
 *   the engine as if that draft were the installed base (a provider plan the engine lowers
 *   itself), so its turns refine the draft and its build is the draft's; the relay sends no base
 *   for either. The view is then corrected: nothing is installed, and the changes are everything
 *   the draft adds.
 * - Its first turn (no valid draft yet) runs the engine's own turn loop here, on an empty plan of
 *   the new feature, with the engine's checker and lowering.
 */

const MAX_CONVERSATION_LINES = 40;
const PLACEHOLDER = `sha256:${'f'.repeat(64)}`;
const KEPT = 'your last valid preview is kept';

export interface NewFeatureOptions {
  readonly catalog: CapabilityCatalog;
  readonly contract: unknown;
  readonly plans: readonly unknown[];
  readonly fixtures: readonly unknown[];
  readonly adapter: AuthoringAdapter;
}

type Plan = Readonly<Record<string, unknown>>;
type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A conversation's preview fixtures as the engine reads them (a missing description is empty). */
function suppliedFixtures(conversation: AuthoringConversation): Json | undefined {
  const fixtures = conversation.fixtures;
  if (!isRecord(fixtures)) return undefined;
  return typeof fixtures['description'] === 'string' ? fixtures : { ...fixtures, description: '' };
}

/**
 * The blank plan of a new feature (E3-a's `blankPlan`), which its first draft is written against.
 * It is not a valid plan by itself, so it is shown to the model, never checked or previewed.
 */
function emptyPlan(conversation: AuthoringConversation): FeaturePlan {
  const plan = blankPlan(conversation.feature, conversation.pins);
  const description = conversation.name?.trim();
  return description ? { ...plan, feature: { ...plan.feature, description } } : plan;
}

const sorted = (keys: Iterable<string>) => [...keys].toSorted();

/** Why a new feature's conversation takes no more turns: it was published. */
function published(conversation: AuthoringConversation) {
  const { installed } = conversation;
  if (installed === null) return undefined;
  const name = conversation.name ?? 'This feature';
  const fromHere = conversation.candidates.some(
    (candidate) => candidate.artifactDigest === installed.artifactDigest,
  );
  return {
    code: 'stale_base',
    message: fromHere
      ? `${name} is published from this conversation (version ${installed.version}). To change it further, start a new conversation from the published version.`
      : `${name} was published (version ${installed.version}) after this conversation started. Studio does not move a draft onto a published version: nothing was changed and ${KEPT}. Start a new conversation from the published version to change it.`,
  };
}

const hasNavigation = (page: unknown): boolean => isRecord(page) && isRecord(page['navigation']);

/** Everything a new feature's draft adds, in the engine's change words (`review.ts`). */
function addedBy(plan: Plan) {
  const pages = isRecord(plan['pages']) ? plan['pages'] : {};
  const collections = isRecord(plan['collections']) ? plan['collections'] : {};
  const permissions = Array.isArray(plan['permissions']) ? plan['permissions'] : [];
  return [
    // Pages in the navigation first (the preview opens the first added page), then the rest.
    ...Object.keys(pages)
      .toSorted((a, b) => Number(hasNavigation(pages[b])) - Number(hasNavigation(pages[a])))
      .map((id) => {
        const page = pages[id];
        return {
          kind: 'page_added',
          subject: id,
          before: null,
          after: isRecord(page) ? page['title'] : id,
        };
      }),
    ...sorted(Object.keys(collections)).map((name) => ({
      kind: 'collection_added',
      subject: name,
      before: null,
      after: name,
    })),
    ...sorted(permissions.filter((name): name is string => typeof name === 'string')).map(
      (name) => ({ kind: 'permission_added', subject: name, before: null, after: name }),
    ),
  ];
}

export function withNewFeatures(options: NewFeatureOptions): StudioAuthoring {
  const { catalog, contract, adapter } = options;
  const standard = createAuthoringEngine({ ...options });
  const declaredRoles = new Set(Object.keys(catalog.roles ?? {}));

  /** An engine with the conversation's supplied fixtures and plans (and the committed ones). */
  function engineFor(conversation: AuthoringConversation, plans: readonly unknown[] = []) {
    const fixtures = suppliedFixtures(conversation);
    const offered = conversation.base.origin.kind === 'provider' ? conversation.base.plan : null;
    if (!fixtures && !offered && plans.length === 0) return standard;
    try {
      return createAuthoringEngine({
        ...options,
        plans: [...options.plans, ...(offered ? [offered] : []), ...plans],
        fixtures: fixtures
          ? [
              ...options.fixtures.filter(
                (value) => !isRecord(value) || value['feature'] !== conversation.feature,
              ),
              fixtures,
            ]
          : options.fixtures,
      });
    } catch {
      // A supplied plan or fixtures that do not check: the committed ones decide (fail closed).
      return standard;
    }
  }

  /** A stored or proposed plan of the new feature, pinned and checked, with its lowering. */
  function evaluate(conversation: AuthoringConversation, proposed: Plan) {
    const plan = { ...proposed, pins: { ...conversation.pins } };
    const check = checkPlan({ plan, catalog, contract });
    const diagnostics = [...check.diagnostics];
    if (check.plan && check.plan.feature.id !== conversation.feature) {
      diagnostics.push({
        code: 'authoring.feature_changed',
        severity: 'error',
        pointer: '/feature/id',
        message: `a draft writes \`${conversation.feature}\`, not \`${check.plan.feature.id}\``,
        alternative: `Keep feature.id \`${conversation.feature}\`.`,
      });
    }
    if (!check.ok || !check.plan || check.plan.feature.id !== conversation.feature) {
      return { ok: false as const, diagnostics };
    }
    const lowered = lowerPlan(check.plan, catalog);
    return {
      ok: true as const,
      version: check.plan.feature.version,
      lowered,
      draft: {
        plan,
        planDigest: digestJson(plan),
        manifestDigest: lowered.manifestDigest,
        warnings: diagnostics.filter((diagnostic) => diagnostic.severity === 'warning'),
      },
    };
  }

  /** The new feature's conversation as the engine can take it: its valid draft as the base. */
  function onDraft(conversation: AuthoringConversation) {
    const draft = conversation.draft;
    if (!draft) return undefined;
    const checked = evaluate(conversation, draft.plan);
    if (!checked.ok) return undefined;
    const { version } = checked;
    const asBase: AuthoringConversation = {
      ...conversation,
      base: {
        version,
        artifactDigest: PLACEHOLDER,
        manifestDigest: checked.lowered.manifestDigest,
        installedAt: null,
        origin: { kind: 'provider' },
        plan: null,
        problem: null,
      },
      installed: {
        artifactDigest: PLACEHOLDER,
        version,
        origin: { kind: 'provider' },
        cause: 'provider_installed',
      },
    };
    return { engine: engineFor(conversation, [draft.plan]), conversation: asBase };
  }

  function blankView(conversation: AuthoringConversation): Json {
    const drafted = onDraft(conversation);
    const view: Json = drafted
      ? drafted.engine.view(drafted.conversation)
      : engineFor(conversation).view(conversation);
    const shown = isRecord(view['conversation']) ? view['conversation'] : {};
    const draft = isRecord(view['draft']) && conversation.draft ? view['draft'] : null;
    const notice =
      published(conversation)?.message ??
      (conversation.draft && !drafted
        ? 'The saved draft no longer passes the checks of the current catalog, so it is not shown.'
        : null);
    return {
      ...view,
      conversation: { ...shown, base: null, current: conversation.installed === null },
      notice,
      installed: null,
      draft:
        draft && conversation.draft
          ? { ...draft, changes: addedBy(conversation.draft.plan) }
          : null,
    };
  }

  async function firstTurn(
    conversation: AuthoringConversation,
    message: string,
    signal: AbortSignal,
  ): Promise<AuthoringResponse> {
    const fixtures = suppliedFixtures(conversation);
    const brief = buildBrief({
      catalog,
      catalogDigest: conversation.pins.catalog,
      contractDigest: conversation.pins.contract,
      base: {
        kind: 'installed',
        feature: conversation.feature,
        version: '0.1.0',
        artifactDigest: PLACEHOLDER,
        manifestDigest: PLACEHOLDER,
        plan: emptyPlan(conversation),
      },
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the control plane checked their shape; the engine re-checks a build's
      fixtures: fixtures as Parameters<typeof buildBrief>[0]['fixtures'],
    });
    const outcome = await runTurn({
      adapter,
      system: SYSTEM_PROMPT,
      brief,
      conversation: conversation.turns
        .slice(-MAX_CONVERSATION_LINES)
        .map((turn) => ({ from: turn.author, text: turnText(turn) })),
      message,
      declaredRoles,
      evaluate: (plan) => evaluate(conversation, plan),
      signal,
    });
    return {
      kind: 'save',
      save: {
        expectedVersion: conversation.version,
        baseArtifactDigest: null,
        state: nextPhase(outcome.kind, false),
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
  }

  return {
    pins: standard.pins,

    view(conversation) {
      if (conversation.start === 'blank')
        return JSON.parse(JSON.stringify(blankView(conversation)));
      return engineFor(conversation).view(conversation);
    },

    async respond(input) {
      const { conversation } = input;
      if (conversation.start !== 'blank') return engineFor(conversation).respond(input);
      const stale = published(conversation);
      if (stale) return { kind: 'refuse', refusal: stale };
      const drafted = onDraft(conversation);
      if (drafted) return drafted.engine.respond({ ...input, conversation: drafted.conversation });
      // The engine's own admission checks (stale draft, turn limit); nothing is installed yet.
      const refused = refusal(
        {
          ...conversation,
          installed: {
            artifactDigest: conversation.base.artifactDigest,
            version: conversation.base.version,
            origin: { kind: 'provider' },
            cause: 'provider_installed',
          },
        },
        input.expectedVersion,
        undefined,
      );
      if (refused) return { kind: 'refuse', refusal: refused };
      return firstTurn(conversation, input.message, input.signal);
    },

    prepareCandidate(input) {
      const { conversation } = input;
      if (conversation.start !== 'blank') return engineFor(conversation).prepareCandidate(input);
      const stale = published(conversation);
      if (stale) return { kind: 'refuse', refusal: stale };
      const drafted = onDraft(conversation);
      if (!drafted) {
        return conversation.draft
          ? {
              kind: 'refuse',
              refusal: {
                code: 'draft_invalid',
                message:
                  'The saved draft no longer passes the checks of the current catalog. Nothing was built; ask Studio for the change again.',
              },
            }
          : {
              kind: 'refuse',
              refusal: {
                code: 'no_draft',
                message: 'This conversation has no draft to build yet.',
              },
            };
      }
      return drafted.engine.prepareCandidate({ ...input, conversation: drafted.conversation });
    },
  };
}
