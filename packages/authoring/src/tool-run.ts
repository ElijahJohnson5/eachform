/**
 * Running one tool call of an authoring turn (experience plan §8.3, ADR-0029). Every input is
 * untrusted model output: it is checked here (`parsePlanOps` for batches, the result parser's
 * rules for questions and endings) and a bad call becomes an error result the model can repair,
 * never an exception. Pure apart from the state it updates: no network, no clock.
 */

import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';

import type { ToolCall } from './adapter.ts';
import { applyOps, opProblemLine } from './ops/apply.ts';
import { parsePlanOps } from './ops/parse.ts';
import { OPS_VERSION } from './ops/types.ts';
import type { PlanOpBatch } from './ops/types.ts';
import { planSummary } from './plan-summary.ts';
import type { PlanDiagnostic } from './plan/check.ts';
import { parseAuthoringResult } from './result.ts';
import type { ResultOption } from './result.ts';
import { bounded } from './tool-catalog.ts';
import type { CatalogTools } from './tool-catalog.ts';

/** The provisional draft of a running turn. */
export interface RunState {
  plan: FeaturePlan;
  readonly published: FeaturePlan | null;
  readonly batches: PlanOpBatch[];
  readonly lines: string[];
}

/** How a turn ended, from an ending tool. */
export type Ending =
  | {
      readonly kind: 'ask';
      readonly question: string;
      readonly about: 'role' | 'value' | 'other';
      readonly options: readonly ResultOption[];
    }
  | { readonly kind: 'finish'; readonly summary: string; readonly notes: readonly string[] }
  | {
      readonly kind: 'unsupported';
      readonly explanation: string;
      readonly requested: readonly string[];
      readonly alternatives: readonly ResultOption[];
    };

export type CallOutcome =
  | {
      readonly kind: 'result';
      readonly content: string;
      readonly isError: boolean;
      /** Set when the call applied a batch: its changelog lines. */
      readonly applied?: readonly string[];
      /** Set when a batch was refused: its problems, as the turn's diagnostics. */
      readonly refused?: readonly PlanDiagnostic[];
    }
  | { readonly kind: 'end'; readonly ending: Ending; readonly content: string };

export interface RunContext {
  readonly catalog: CapabilityCatalog;
  readonly contract: unknown;
  readonly tools: CatalogTools;
  readonly declaredRoles: ReadonlySet<string>;
}

/** `plan_read` returns a whole plan (at most 64 KiB) uncut. */
const MAX_PLAN_READ = 72 * 1024;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const error = (content: string): CallOutcome => ({ kind: 'result', content, isError: true });
const ok = (content: string): CallOutcome => ({ kind: 'result', content, isError: false });

/** Exactly these members (and only them) on a call's input; else a problem line. */
function members(input: unknown, required: readonly string[], optional: readonly string[] = []) {
  if (!isRecord(input)) return 'the input must be a JSON object';
  const allowed = new Set([...required, ...optional]);
  const extra = Object.keys(input).filter((key) => !allowed.has(key));
  const missing = required.filter((key) => !(key in input));
  if (extra.length > 0)
    return `unknown member ${extra.join(', ')}; send only ${[...allowed].join(', ')}`;
  if (missing.length > 0) return `missing ${missing.join(', ')}`;
  return undefined;
}

/** A JSON Pointer's value in `document`, or `undefined`. */
function pointed(document: unknown, path: string): unknown {
  if (path === '' || path === '/') return document;
  if (!path.startsWith('/')) return undefined;
  let value: unknown = document;
  for (const raw of path.slice(1).split('/')) {
    const part = raw.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(value)) value = /^\d+$/.test(part) ? value[Number(part)] : undefined;
    else if (isRecord(value) && Object.hasOwn(value, part)) value = value[part];
    else return undefined;
  }
  return value;
}

function applyBatch(call: ToolCall, state: RunState, context: RunContext): CallOutcome {
  const problem = members(call.input, ['ops', 'reason']);
  if (problem) return error(`plan_apply: ${problem}. Nothing changed.`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- members() checked it is an object
  const input = call.input as Readonly<Record<string, unknown>>;
  if (typeof input['reason'] !== 'string' || input['reason'].length > 300) {
    return error('plan_apply: reason must be a string of at most 300 characters. Nothing changed.');
  }
  const parsed = parsePlanOps({ opsVersion: OPS_VERSION, ops: input['ops'] });
  if (!parsed.ok) {
    return error(
      `Not applied: nothing changed. Problems:\n${parsed.problems.map((item) => `- ${opProblemLine(item)}`).join('\n')}`,
    );
  }
  const { ops } = parsed.batch;
  const result = applyOps(state.plan, ops, {
    catalog: context.catalog,
    contract: context.contract,
    published: state.published,
  });
  if (!result.ok) {
    const errors = result.problems.filter((item) => item.severity === 'error');
    const lines = errors.map((item) => `- ${opProblemLine(item, ops)}`);
    return {
      kind: 'result',
      isError: true,
      content: `Not applied: nothing changed. Problems:\n${lines.join('\n')}`,
      refused: errors.map(({ code, severity, message, alternative, pointer }) => ({
        code,
        severity,
        message,
        alternative,
        pointer: pointer ?? '',
      })),
    };
  }
  state.plan = result.plan;
  state.batches.push(parsed.batch);
  const lines = result.changelog.map((line) => line.text);
  state.lines.push(...lines);
  const warnings = result.problems
    .filter((item) => item.severity === 'warning')
    .map((item) => `- ${opProblemLine(item, ops)}`);
  return {
    kind: 'result',
    isError: false,
    applied: lines,
    content: bounded(
      [
        `Applied. Changes:\n${lines.map((line) => `- ${line}`).join('\n') || '- (nothing visible changed)'}`,
        warnings.length > 0 ? `Warnings:\n${warnings.join('\n')}` : '',
        `The draft now:\n${planSummary(result.plan)}`,
      ]
        .filter(Boolean)
        .join('\n\n'),
    ),
  };
}

/** An ending call checked by the result parser's rules (lengths, options, plain text). */
function ending(call: ToolCall, state: RunState, context: RunContext): CallOutcome {
  const input = call.input;
  if (call.name === 'ask') {
    const problem = members(input, ['question', 'about', 'options']);
    if (problem || !isRecord(input)) return error(`ask: ${problem ?? 'bad input'}`);
    const parsed = parseAuthoringResult({
      kind: 'clarify',
      message: input['question'],
      about: input['about'],
      options: input['options'],
      planJson: '',
      notes: [],
    });
    if (!parsed.ok || parsed.result.kind !== 'clarify') {
      return error(`ask: ${parsed.ok ? 'not a question' : parsed.problems.join('; ')}`);
    }
    const { result } = parsed;
    const unknown =
      result.about === 'role'
        ? result.options.filter((item) => !context.declaredRoles.has(item.value))
        : [];
    if (unknown.length > 0) {
      return error(
        `ask: ${unknown.map((item) => item.value).join(', ')} is not a declared role; offer only ${[...context.declaredRoles].toSorted().join(', ')}`,
      );
    }
    return {
      kind: 'end',
      content: 'The question is sent; the turn ends.',
      ending: {
        kind: 'ask',
        question: result.question,
        about: result.about,
        options: result.options,
      },
    };
  }
  if (call.name === 'unsupported') {
    const problem = members(input, ['explanation', 'missing', 'alternatives']);
    if (problem || !isRecord(input)) return error(`unsupported: ${problem ?? 'bad input'}`);
    const parsed = parseAuthoringResult({
      kind: 'unsupported',
      message: input['explanation'],
      about: 'none',
      options: input['alternatives'],
      planJson: '',
      notes: input['missing'],
    });
    if (!parsed.ok || parsed.result.kind !== 'unsupported') {
      return error(`unsupported: ${parsed.ok ? 'bad input' : parsed.problems.join('; ')}`);
    }
    const { result } = parsed;
    return {
      kind: 'end',
      content: 'The turn ends without changes.',
      ending: {
        kind: 'unsupported',
        explanation: result.explanation,
        requested: result.requested,
        alternatives: result.alternatives,
      },
    };
  }
  const problem = members(input, ['summary', 'notes']);
  if (problem || !isRecord(input)) return error(`finish: ${problem ?? 'bad input'}`);
  if (state.batches.length === 0) {
    return error(
      'finish: no batch was applied in this turn, so the draft is unchanged. Apply the change with plan_apply first, or end with ask or unsupported.',
    );
  }
  // The result parser's text rules, with a placeholder plan (the draft is checked separately).
  const parsed = parseAuthoringResult({
    kind: 'plan',
    message: input['summary'],
    about: 'none',
    options: [],
    planJson: '{}',
    notes: input['notes'],
  });
  if (!parsed.ok || parsed.result.kind !== 'plan') {
    return error(`finish: ${parsed.ok ? 'bad input' : parsed.problems.join('; ')}`);
  }
  return {
    kind: 'end',
    content: 'The draft is saved; the turn ends.',
    ending: { kind: 'finish', summary: parsed.result.summary, notes: parsed.result.notes },
  };
}

/** Runs one call against the turn's state. */
export function runCall(call: ToolCall, state: RunState, context: RunContext): CallOutcome {
  const { input } = call;
  switch (call.name) {
    case 'catalog_search': {
      const problem = members(input, ['query']);
      if (problem || !isRecord(input) || typeof input['query'] !== 'string') {
        return error(`catalog_search: ${problem ?? 'query must be a string'}`);
      }
      return ok(context.tools.search(input['query'].slice(0, 200)));
    }
    case 'catalog_describe': {
      const problem = members(input, ['id']);
      if (problem || !isRecord(input) || typeof input['id'] !== 'string') {
        return error(`catalog_describe: ${problem ?? 'id must be a string'}`);
      }
      const detail = context.tools.describe(input['id']);
      return detail === undefined
        ? error(
            `catalog_describe: there is no ${JSON.stringify(input['id'].slice(0, 80))}. Ids: ${context.tools.ids().join(', ')}`,
          )
        : ok(detail);
    }
    case 'plan_read': {
      const problem = members(input, [], ['path']);
      if (problem || !isRecord(input)) return error(`plan_read: ${problem ?? 'bad input'}`);
      const path = input['path'] ?? '';
      if (typeof path !== 'string') return error('plan_read: path must be a JSON Pointer string');
      const value = pointed(state.plan, path);
      return value === undefined
        ? error(`plan_read: nothing at ${path.slice(0, 120)}`)
        : ok(bounded(JSON.stringify(value), MAX_PLAN_READ));
    }
    case 'plan_apply':
      return applyBatch(call, state, context);
    case 'ask':
    case 'finish':
    case 'unsupported':
      return ending(call, state, context);
    default:
      return error(
        `There is no tool ${JSON.stringify(call.name.slice(0, 64))}. Tools: catalog_search, catalog_describe, plan_read, plan_apply, ask, finish, unsupported.`,
      );
  }
}
