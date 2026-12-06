/**
 * The conversation loop as a state machine (ADR-0023). Pure: no I/O, no clock.
 *
 * Phases (stored with the conversation):
 *
 * ```
 *                 clarification                      draft (checked)
 *   open ─────────────────────────► clarifying ─────────────────────────► previewing
 *    │  ▲                               │  ▲                                │  ▲
 *    │  └─ unsupported / invalid ───────┘  └──── clarification ─────────────┘  │
 *    │       (no draft yet)                                                     │
 *    └────────────── draft (checked) ──────────────────────────────────────────┘
 *   previewing ── unsupported / invalid ──► previewing (the last valid draft stays)
 * ```
 *
 * Before any model call a turn is **admitted** or refused, in this order: the base plan is known
 * and verified (`base_unknown`, or for a Studio-published base `base_missing`, `base_mismatch`,
 * `base_pins_changed`: `base.ts`), the feature is still installed (`not_installed`) and still runs
 * the base revision (`stale_base`, naming the change), the browser saw the current conversation
 * version (`stale_draft`), and the conversation has turns left (`turn_limit`). A refused turn
 * changes nothing; the control plane repeats the version and base checks when the turn is saved.
 */

import type { AuthoringConversation, ConversationState } from '@eachform/server/studio';

import { baseLabel, describeChange } from './base.ts';
import { featureLabel, featureLabelFirst } from './feature-label.ts';

/** What one admitted turn produced. */
export type OutcomeKind = 'clarification' | 'draft' | 'unsupported' | 'invalid';

export type RefusalCode =
  | 'base_unknown'
  | 'base_missing'
  | 'base_mismatch'
  | 'base_pins_changed'
  | 'not_installed'
  | 'stale_base'
  | 'stale_draft'
  | 'turn_limit';

export interface LoopRefusal {
  /** One of {@link RefusalCode}, or the control plane's code for an unusable base lineage. */
  readonly code: RefusalCode | (string & {});
  readonly message: string;
}

/** The phase after an outcome. `hasDraft`: the conversation had a valid draft before the turn. */
export function nextPhase(outcome: OutcomeKind, hasDraft: boolean): ConversationState {
  if (outcome === 'clarification') return 'clarifying';
  if (outcome === 'draft') return 'previewing';
  // Unsupported or invalid: the last valid draft (if any) stays.
  return hasDraft ? 'previewing' : 'open';
}

const KEPT = 'Your last valid preview is kept.';

/**
 * Why the conversation cannot take a turn now, or `undefined` when it can. `baseRefusal`: why the
 * engine cannot use the conversation's base plan (`base.ts`), if it cannot.
 */
export function refusal(
  conversation: AuthoringConversation,
  expectedVersion: number,
  baseRefusal: LoopRefusal | undefined,
  options: { readonly edit?: boolean } = {},
): LoopRefusal | undefined {
  const { base, installed } = conversation;
  // An edit is re-applied onto the latest saved draft (stable ids); a request is not.
  const later = (): LoopRefusal | undefined => {
    if (!options.edit && expectedVersion !== conversation.version) {
      return staleDraft(conversation, expectedVersion);
    }
    return !options.edit && conversation.authorTurns >= conversation.maxAuthorTurns
      ? turnLimit(conversation)
      : undefined;
  };
  if (conversation.start === 'blank') return publishedRefusal(conversation) ?? later();
  if (baseRefusal) return baseRefusal;
  if (installed === null) {
    return {
      code: 'not_installed',
      message: `${featureLabelFirst(conversation)} is no longer installed for your organization, so Studio does not change this draft. ${KEPT}`,
    };
  }
  if (installed.artifactDigest !== base.artifactDigest) {
    return {
      code: 'stale_base',
      message: `Your organization's installed ${featureLabel(conversation)} changed after this conversation started from revision ${baseLabel(base)}: ${describeChange(installed)}. Studio does not move a draft onto a different revision: nothing was changed and ${KEPT.charAt(0).toLowerCase()}${KEPT.slice(1)} Start a new conversation from the installed revision to continue.`,
    };
  }
  return later();
}

function staleDraft(conversation: AuthoringConversation, expectedVersion: number): LoopRefusal {
  return {
    code: 'stale_draft',
    message: `This conversation changed in another window (it is at version ${conversation.version}; your request was based on version ${expectedVersion}). Nothing was changed and ${KEPT.charAt(0).toLowerCase()}${KEPT.slice(1)} Reload the conversation and send your request again.`,
  };
}

function turnLimit(conversation: AuthoringConversation): LoopRefusal {
  return {
    code: 'turn_limit',
    message: `This conversation has reached its limit of ${conversation.maxAuthorTurns} requests. ${KEPT} Start a new conversation to continue.`,
  };
}

/**
 * Why a new feature's conversation (ADR-0033) takes no more turns: the feature was published. Its
 * next changes start from the published version in a new conversation.
 */
export function publishedRefusal(conversation: AuthoringConversation): LoopRefusal | undefined {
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
      : `${name} was published (version ${installed.version}) after this conversation started. Studio does not move a draft onto a published version: nothing was changed and your last valid preview is kept. Start a new conversation from the published version to change it.`,
  };
}
