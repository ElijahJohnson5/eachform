/**
 * The deterministic authoring adapter (ADR-0023): a test double for a model, driven by a script
 * of steps. It is how the engine is tested and how the reference demo and e2e run without a model
 * provider. The engine treats its output exactly like a model's: parsed strictly and checked.
 *
 * A step applies when every phrase of `when.includes` occurs in the administrator's latest message
 * (case-insensitive) and `when.attempt` (default 0: the first attempt of a turn; 1, 2: repairs)
 * matches, and, with `when.place`, the tool brief's place is that slot (Studio "Add something
 * here"; a step without it applies anywhere). The first applicable step answers. A reply is an envelope (`result.ts`) where a `plan`
 * reply gives `patch` (RFC 6902 `add`/`replace`/`remove` operations) instead of `planJson`: the
 * patch is applied to the brief's base plan, and the result is serialized. `raw` replies are
 * returned verbatim (for invalid-output tests). Without an applicable step the adapter answers
 * `unsupported` with a fixed sentence.
 *
 * The script is test data, kept outside the engine: the engine never branches on its content.
 */

import type {
  AuthoringAdapter,
  AuthoringRequest,
  ToolCall,
  ToolStep,
  ToolTurnRequest,
} from './adapter.ts';
import type { ResultOption } from './result.ts';

type PatchOp =
  | { readonly op: 'add' | 'replace'; readonly path: string; readonly value: unknown }
  | { readonly op: 'remove'; readonly path: string };

export type ScriptReply =
  | {
      readonly kind: 'clarify';
      readonly message: string;
      readonly about: 'role' | 'value' | 'other';
      readonly options: readonly ResultOption[];
    }
  | {
      readonly kind: 'plan';
      readonly message: string;
      readonly patch: readonly PatchOp[];
      readonly notes?: readonly string[];
    }
  | {
      readonly kind: 'unsupported';
      readonly message: string;
      readonly notes?: readonly string[];
      readonly options?: readonly ResultOption[];
    }
  | { readonly raw: unknown };

/** One scripted tool call (`id` is generated). */
export interface ScriptCall {
  readonly name: string;
  readonly input: unknown;
}

/**
 * A scripted step: a single-shot `reply`, or for a tool turn `tools`: the calls of each model step
 * in order (a step is one call or a list of calls). A `reply` step also answers tool turns: it is
 * played as `plan_read`, then `plan_apply` of the patched plan as one `replacePlan`, then `finish`
 * (or as `ask` / `unsupported`; a `raw` reply is a step without calls).
 */
interface ScriptWhen {
  readonly includes: readonly string[];
  readonly attempt?: number;
  /** The slot the tool brief's `place` names. */
  readonly place?: string;
}

export type ScriptStep =
  | { readonly when: ScriptWhen; readonly reply: ScriptReply }
  | { readonly when: ScriptWhen; readonly tools: readonly (ScriptCall | readonly ScriptCall[])[] };

export interface AuthoringScript {
  readonly script: 1;
  readonly steps: readonly ScriptStep[];
}

export const NO_SCRIPTED_REPLY =
  'The scripted adapter has no reply for this message. Nothing was changed.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `/a/b~1c` → `['a', 'b/c']`. */
function segments(path: string): string[] {
  if (!path.startsWith('/')) throw new TypeError(`patch path ${path} is not a JSON Pointer`);
  return path
    .slice(1)
    .split('/')
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

/** Applies a patch to a copy of `document`. */
export function applyPatch(document: unknown, patch: readonly PatchOp[]): unknown {
  const root: unknown = structuredClone(document);
  for (const operation of patch) {
    const parts = segments(operation.path);
    const last = parts.pop();
    if (last === undefined) throw new TypeError('a patch cannot replace the whole plan');
    let parent: unknown = root;
    for (const part of parts) {
      parent = Array.isArray(parent)
        ? parent[Number(part)]
        : isRecord(parent)
          ? parent[part]
          : undefined;
    }
    if (Array.isArray(parent)) {
      const index = last === '-' ? parent.length : Number(last);
      if (operation.op === 'remove') parent.splice(index, 1);
      else if (operation.op === 'add') parent.splice(index, 0, structuredClone(operation.value));
      else parent[index] = structuredClone(operation.value);
    } else if (isRecord(parent)) {
      if (operation.op === 'remove') Reflect.deleteProperty(parent, last);
      else parent[last] = structuredClone(operation.value);
    } else {
      throw new TypeError(`patch path ${operation.path} does not exist`);
    }
  }
  return root;
}

function basePlan(request: AuthoringRequest): unknown {
  const base = request.brief.document['base'];
  return isRecord(base) ? base['plan'] : undefined;
}

/** The envelope for a scripted reply. */
function envelope(reply: ScriptReply, request: AuthoringRequest): unknown {
  if ('raw' in reply) return structuredClone(reply.raw);
  switch (reply.kind) {
    case 'clarify':
      return {
        kind: 'clarify',
        message: reply.message,
        about: reply.about,
        options: reply.options,
        planJson: '',
        notes: [],
      };
    case 'plan': {
      // Scripts patch plans as authored: a saved draft is stored normalized (ADR-0029).
      const plan = applyPatch(singleViews(structuredClone(basePlan(request))), reply.patch);
      // The engine pins drafts itself; a scripted plan pins what the brief says, like a model.
      if (isRecord(plan)) plan['pins'] = request.brief.document['pins'];
      return {
        kind: 'plan',
        message: reply.message,
        about: 'none',
        options: [],
        planJson: JSON.stringify(plan),
        notes: reply.notes ?? [],
      };
    }
    default:
      return {
        kind: 'unsupported',
        message: reply.message,
        about: 'none',
        options: reply.options ?? [],
        planJson: '',
        notes: reply.notes ?? [],
      };
  }
}

/** Checks a script document's shape (it comes from a file). */
export function parseScript(value: unknown): AuthoringScript {
  if (!isRecord(value) || value['script'] !== 1 || !Array.isArray(value['steps'])) {
    throw new TypeError('authoring script: expected { script: 1, steps: [...] }');
  }
  for (const [index, step] of value['steps'].entries()) {
    const when = isRecord(step) ? step['when'] : undefined;
    if (
      !isRecord(step) ||
      !isRecord(when) ||
      !Array.isArray(when['includes']) ||
      !when['includes'].every((phrase) => typeof phrase === 'string') ||
      (when['attempt'] !== undefined && typeof when['attempt'] !== 'number') ||
      (when['place'] !== undefined && typeof when['place'] !== 'string') ||
      !(isRecord(step['reply']) || Array.isArray(step['tools']))
    ) {
      throw new TypeError(
        `authoring script: step ${index} needs when.includes and a reply or tools`,
      );
    }
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape checked above; replies are parsed as results by the engine
  return value as unknown as AuthoringScript;
}

/** The first step for `message` at `attempt`, in `place` (the tool brief's slot, if any). */
function matching(script: AuthoringScript, message: string, attempt: number, place?: string) {
  const lower = message.toLowerCase();
  return script.steps.find(
    ({ when }) =>
      (when.attempt ?? 0) === attempt &&
      (when.place === undefined || when.place === place) &&
      when.includes.every((phrase) => lower.includes(phrase.toLowerCase())),
  );
}

/** The slot a tool brief's `place` names, if it has one. */
function briefPlace(request: ToolTurnRequest): string | undefined {
  const place: unknown = Reflect.get(request.brief.document, 'place');
  const slot: unknown =
    typeof place === 'object' && place !== null ? Reflect.get(place, 'slot') : undefined;
  return typeof slot === 'string' ? slot : undefined;
}

/** A deterministic adapter answering from `script`. */
export function createScriptedAdapter(script: AuthoringScript): AuthoringAdapter {
  return {
    name: 'scripted',
    step: (request) => {
      try {
        return Promise.resolve(scriptedStep(script, request));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
    propose(request) {
      const attempt = request.repairs.length;
      const step = matching(script, request.message, attempt);
      if (!step || !('reply' in step)) {
        return Promise.resolve({
          kind: 'unsupported',
          message: NO_SCRIPTED_REPLY,
          about: 'none',
          options: [],
          planJson: '',
          notes: [],
        });
      }
      try {
        return Promise.resolve(envelope(step.reply, request));
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
}

/** Refused batches so far in a tool turn: the `attempt` a reply step is matched at. */
function refusedBatches(request: ToolTurnRequest): number {
  return request.exchanges.reduce(
    (count, exchange) =>
      count +
      exchange.step.calls.filter(
        (call, index) => call.name === 'plan_apply' && exchange.results[index]?.isError === true,
      ).length,
    0,
  );
}

const calls = (step: number, list: readonly ScriptCall[]): ToolCall[] =>
  list.map((call, index) => ({
    id: `scripted-${step}-${index}`,
    name: call.name,
    input: call.input,
  }));

/** `plan` with each page's `views: [{ id: "view", … }]` written back as `view: {…}`. */
function singleViews(plan: unknown): unknown {
  if (!isRecord(plan) || !isRecord(plan['pages'])) return plan;
  for (const page of Object.values(plan['pages'])) {
    if (!isRecord(page) || !Array.isArray(page['views']) || page['views'].length !== 1) continue;
    const [only] = page['views'];
    if (!isRecord(only) || only['id'] !== 'view') continue;
    const { id: _id, ...view } = only;
    delete page['views'];
    page['view'] = view;
  }
  return plan;
}

/** A `reply` step played through the tools (see {@link ScriptStep}). */
function replyStep(reply: ScriptReply, request: ToolTurnRequest, step: number): ToolStep {
  if ('raw' in reply) return { text: JSON.stringify(reply.raw ?? null), calls: [] };
  switch (reply.kind) {
    case 'clarify':
      return {
        text: '',
        calls: calls(step, [
          {
            name: 'ask',
            input: { question: reply.message, about: reply.about, options: reply.options },
          },
        ]),
      };
    case 'unsupported':
      return {
        text: '',
        calls: calls(step, [
          {
            name: 'unsupported',
            input: {
              explanation: reply.message,
              missing: reply.notes ?? [],
              alternatives: reply.options ?? [],
            },
          },
        ]),
      };
    default: {
      const last = request.exchanges.at(-1);
      const read = last?.step.calls.findIndex((call) => call.name === 'plan_read') ?? -1;
      const applied = last?.step.calls.some(
        (call, index) => call.name === 'plan_apply' && last.results[index]?.isError === false,
      );
      if (applied) {
        return {
          text: '',
          calls: calls(step, [
            { name: 'finish', input: { summary: reply.message, notes: reply.notes ?? [] } },
          ]),
        };
      }
      const current = read >= 0 ? last?.results[read] : undefined;
      if (!current || current.isError)
        return { text: '', calls: calls(step, [{ name: 'plan_read', input: {} }]) };
      // Scripts patch plans as authored: a page's single view as `view` (ADR-0029 normalizes it).
      const plan = applyPatch(singleViews(JSON.parse(current.content)), reply.patch);
      if (isRecord(plan)) plan['pins'] = request.brief.document['pins'];
      return {
        text: '',
        calls: calls(step, [
          { name: 'plan_apply', input: { ops: [{ op: 'replacePlan', plan }], reason: 'scripted' } },
        ]),
      };
    }
  }
}

/** The next step of a scripted tool turn. */
function scriptedStep(script: AuthoringScript, request: ToolTurnRequest): ToolStep {
  const step = request.exchanges.length;
  const found = matching(script, request.message, refusedBatches(request), briefPlace(request));
  if (!found) {
    return {
      text: '',
      calls: calls(step, [
        {
          name: 'unsupported',
          input: { explanation: NO_SCRIPTED_REPLY, missing: [], alternatives: [] },
        },
      ]),
    };
  }
  if ('reply' in found) return replyStep(found.reply, request, step);
  const next = found.tools[step];
  if (next === undefined) return { text: 'The script has no more steps.', calls: [] };
  return { text: '', calls: calls(step, Array.isArray(next) ? next : [next]) };
}
