/**
 * Turn bodies as the control plane stores them (bounded JSON, ADR-0023) and as the browser and
 * the adapter see them. A Studio reply stores only what it says to the administrator, never the
 * brief, prompts or the model's raw output; the draft plan is stored separately (pinned).
 */

import type { JsonObject } from '@eachform/server';
import type { AuthoringTurnRecord } from '@eachform/server/studio';

import { DEFAULT_TENANT_WORDS, tenantRefusal } from './tenant-text.ts';
import type { TenantProblem, TenantWords } from './tenant-text.ts';
import type { TurnOutcome } from './turn.ts';

const MAX_DIAGNOSTICS = 8;
/** Changelog lines a stored reply keeps (the turn's history keeps them all). */
export const MAX_STORED_CHANGES = 40;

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
        changes: (outcome.changes ?? []).slice(0, MAX_STORED_CHANGES),
        ...(outcome.toolCalls === undefined ? {} : { toolCalls: outcome.toolCalls }),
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
          severity: diagnostic.severity,
          pointer: diagnostic.pointer,
          message: diagnostic.message,
        })),
      };
  }
}

export interface TurnView {
  readonly seq: number;
  readonly from: 'admin' | 'studio';
  readonly kind: string;
  readonly text: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly details: readonly string[];
  /** What the turn changed in the draft (changelog lines), for drafts and edits. */
  readonly changes: readonly string[];
  /** The id of the turn that stored it, if any. */
  readonly turnId: string | null;
  /**
   * A refusal's precise explanation and checker messages, for provider staff under Technical
   * details (Studio shows them only with `showTechnicalDetails`).
   */
  readonly technical?: readonly string[];
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function strs(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function options(value: unknown): { value: string; label: string }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) =>
    typeof item === 'object' && item !== null && 'value' in item && 'label' in item
      ? [{ value: str(item.value), label: str(item.label) }]
      : [],
  );
}

/** Stored diagnostics, read defensively (older turns have no severity). */
function problems(value: unknown): TenantProblem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null || !('code' in item)) return [];
    const severity = 'severity' in item ? str(item.severity) : '';
    const pointer = 'pointer' in item ? str(item.pointer) : '';
    return [{ code: str(item.code), ...(severity ? { severity } : {}), pointer }];
  });
}

/**
 * A stored turn as text (with its choices and details) for the browser. A turn that left the
 * draft as it was reads in the administrator's words (`tenant-text.ts`); its stored explanation
 * and diagnostics stay precise for logs and the model.
 */
export function turnView(
  turn: AuthoringTurnRecord,
  words: TenantWords = DEFAULT_TENANT_WORDS,
): TurnView {
  const { body } = turn;
  const base = {
    seq: turn.seq,
    from: turn.author,
    kind: turn.kind,
    changes: strs(body['changes']),
    turnId: turn.turnId ?? null,
  };
  switch (turn.kind) {
    case 'message':
      return { ...base, text: str(body['text']), options: [], details: [] };
    case 'edit':
      return { ...base, text: str(body['text']), options: [], details: [] };
    case 'clarification':
      return {
        ...base,
        text: str(body['question']),
        options: options(body['options']),
        details: [],
      };
    case 'draft':
      return { ...base, text: str(body['summary']), options: [], details: strs(body['notes']) };
    case 'unsupported':
      return {
        ...base,
        text: str(body['explanation']),
        options: options(body['alternatives']),
        details: strs(body['requested']),
      };
    case 'invalid': {
      const said = tenantRefusal(str(body['reason']), problems(body['diagnostics']), words);
      const diagnostics = Array.isArray(body['diagnostics']) ? body['diagnostics'] : [];
      const technical = [
        str(body['explanation']),
        ...diagnostics.flatMap((item: unknown) =>
          typeof item === 'object' && item !== null && 'message' in item && 'code' in item
            ? [`${str(item.code)}: ${str(item.message)}`]
            : [],
        ),
      ].filter((line) => line !== '');
      return {
        ...base,
        text: said.text,
        options: [],
        details: [...said.details],
        technical: [...new Set(technical)],
      };
    }
    default:
      return { ...base, text: '', options: [], details: [] };
  }
}
