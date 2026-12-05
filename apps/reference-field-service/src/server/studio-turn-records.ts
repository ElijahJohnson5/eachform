import type { runTurn } from '@eachform/authoring';
import type { JsonObject } from '@eachform/server';
import type { AuthoringTurnRecord } from '@eachform/server/studio';

/*
 * TENTATIVE SHIM (ADR-0030): copies of `@eachform/authoring`'s `outcomeBody` and of the text part
 * of `turnView` (`turn-records.ts`), which the package does not export, for the first turn of a
 * new feature (`studio-new-features.ts`). They must store and read turns exactly as the engine
 * does; delete both with the shim once the engine starts new features itself (E3-b).
 */

type TurnOutcome = Awaited<ReturnType<typeof runTurn>>;

const MAX_DIAGNOSTICS = 8;

/** The stored body of a Studio reply. */
export function outcomeBody(outcome: TurnOutcome): JsonObject {
  switch (outcome.kind) {
    case 'clarification':
      return {
        question: outcome.question,
        about: outcome.about,
        options: outcome.options.map(({ value, label }) => ({ value, label })),
      };
    case 'draft':
      return {
        summary: outcome.summary,
        notes: [...outcome.notes],
        planDigest: outcome.draft.planDigest,
        manifestDigest: outcome.draft.manifestDigest,
        attempts: outcome.attempts,
      };
    case 'unsupported':
      return {
        explanation: outcome.explanation,
        requested: [...outcome.requested],
        alternatives: outcome.alternatives.map(({ value, label }) => ({ value, label })),
      };
    default:
      return {
        explanation: outcome.explanation,
        reason: outcome.reason,
        attempts: outcome.attempts,
        diagnostics: outcome.diagnostics.slice(0, MAX_DIAGNOSTICS).map((diagnostic) => ({
          code: diagnostic.code,
          pointer: diagnostic.pointer,
          message: diagnostic.message,
        })),
      };
  }
}

const TEXT: Readonly<Record<string, string>> = {
  message: 'text',
  clarification: 'question',
  draft: 'summary',
  unsupported: 'explanation',
  invalid: 'explanation',
};

/** A stored turn's text, as the adapter sees earlier turns. */
export function turnText(turn: AuthoringTurnRecord): string {
  const key = TEXT[turn.kind];
  const text = key === undefined ? undefined : turn.body[key];
  return typeof text === 'string' ? text : '';
}
