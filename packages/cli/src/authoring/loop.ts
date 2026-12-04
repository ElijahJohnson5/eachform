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
 * (`base_unknown`), the feature is still installed (`not_installed`) and still runs the base
 * revision (`stale_base`), the browser saw the current conversation version (`stale_draft`), and
 * the conversation has turns left (`turn_limit`). A refused turn changes nothing; the control
 * plane repeats the version and base checks when the turn is saved.
 */

import type { AuthoringConversation, ConversationState } from '@eachform/server/studio';

/** What one admitted turn produced. */
export type OutcomeKind = 'clarification' | 'draft' | 'unsupported' | 'invalid';

export type RefusalCode =
  | 'base_unknown'
  | 'not_installed'
  | 'stale_base'
  | 'stale_draft'
  | 'turn_limit';

export interface LoopRefusal {
  readonly code: RefusalCode;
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

/** Why the conversation cannot take a turn now, or `undefined` when it can. */
export function refusal(
  conversation: AuthoringConversation,
  expectedVersion: number,
  baseKnown: boolean,
): LoopRefusal | undefined {
  const { feature, base, installed } = conversation;
  if (!baseKnown) {
    return {
      code: 'base_unknown',
      message: `Studio cannot refine revision ${base.version} of ${feature}: its feature plan is not available to Studio. Ask your provider to make it available.`,
    };
  }
  if (installed === null) {
    return {
      code: 'not_installed',
      message: `${feature} is no longer installed for your organization, so Studio does not change this draft. ${KEPT}`,
    };
  }
  if (installed.artifactDigest !== base.artifactDigest) {
    return {
      code: 'stale_base',
      message: `Your organization's installed ${feature} changed after this conversation started from revision ${base.version}. Studio does not move a draft onto a different revision: nothing was changed and ${KEPT.charAt(0).toLowerCase()}${KEPT.slice(1)} Start a new conversation from the installed revision to continue.`,
    };
  }
  if (expectedVersion !== conversation.version) {
    return {
      code: 'stale_draft',
      message: `This conversation changed in another window (it is at version ${conversation.version}; your request was based on version ${expectedVersion}). Nothing was changed and ${KEPT.charAt(0).toLowerCase()}${KEPT.slice(1)} Reload the conversation and send your request again.`,
    };
  }
  if (conversation.authorTurns >= conversation.maxAuthorTurns) {
    return {
      code: 'turn_limit',
      message: `This conversation has reached its limit of ${conversation.maxAuthorTurns} requests. ${KEPT} Start a new conversation to continue.`,
    };
  }
  return undefined;
}
