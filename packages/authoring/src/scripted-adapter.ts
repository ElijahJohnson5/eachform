/**
 * The deterministic authoring adapter (ADR-0023): a test double for a model, driven by a script
 * of steps. It is how the engine is tested and how the reference demo and e2e run without a model
 * provider. The engine treats its output exactly like a model's: parsed strictly and checked.
 *
 * A step applies when every phrase of `when.includes` occurs in the administrator's latest message
 * (case-insensitive) and `when.attempt` (default 0: the first attempt of a turn; 1, 2: repairs)
 * matches. The first applicable step answers. A reply is an envelope (`result.ts`) where a `plan`
 * reply gives `patch` (RFC 6902 `add`/`replace`/`remove` operations) instead of `planJson`: the
 * patch is applied to the brief's base plan, and the result is serialized. `raw` replies are
 * returned verbatim (for invalid-output tests). Without an applicable step the adapter answers
 * `unsupported` with a fixed sentence.
 *
 * The script is test data, kept outside the engine: the engine never branches on its content.
 */

import type { AuthoringAdapter, AuthoringRequest } from './adapter.ts';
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

export interface ScriptStep {
  readonly when: { readonly includes: readonly string[]; readonly attempt?: number };
  readonly reply: ScriptReply;
}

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
      const plan = applyPatch(basePlan(request), reply.patch);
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
      !isRecord(step['reply'])
    ) {
      throw new TypeError(`authoring script: step ${index} needs when.includes and a reply`);
    }
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape checked above; replies are parsed as results by the engine
  return value as unknown as AuthoringScript;
}

/** A deterministic adapter answering from `script`. */
export function createScriptedAdapter(script: AuthoringScript): AuthoringAdapter {
  return {
    name: 'scripted',
    propose(request) {
      const message = request.message.toLowerCase();
      const attempt = request.repairs.length;
      const step = script.steps.find(
        ({ when }) =>
          (when.attempt ?? 0) === attempt &&
          when.includes.every((phrase) => message.includes(phrase.toLowerCase())),
      );
      if (!step) {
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
