// The rehearsal's scripted answers stay valid plans: each feature step patched onto a blank plan,
// and each follow-up onto the feature it changes, passes the plan checker against the committed
// catalog and contract (the same check Studio runs before it saves a draft).
import { readFileSync } from 'node:fs';

import { blankPlan } from '@eachform/authoring/ops';
import { checkPlan } from '@eachform/authoring/plan';
import { digestJson } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { REPO } from '../managed/service.ts';
import { ASK, rehearsalSteps } from './script.ts';

const DIR = `${REPO}apps/reference-field-service/eachform/contracts`;
const catalog: unknown = JSON.parse(readFileSync(`${DIR}/fieldservice.catalog.json`, 'utf8'));
const contract: unknown = JSON.parse(readFileSync(`${DIR}/fieldservice.contract.json`, 'utf8'));
const blank = blankPlan('studio-tenant-00000000000000000000000000000001', {
  catalog: digestJson(catalog),
  contract: digestJson(contract),
});

interface PatchOp {
  readonly op: 'add' | 'replace' | 'remove';
  readonly path: string;
  readonly value?: unknown;
}

interface Step {
  readonly when: { readonly includes: readonly string[]; readonly attempt?: number };
  readonly reply: { readonly patch: readonly PatchOp[] };
}

/** RFC 6902 add/replace/remove, as the scripted adapter applies them. */
/* oxlint-disable typescript/no-unsafe-type-assertion -- walks plain JSON test data */
function applyPatch(document: unknown, patch: readonly PatchOp[]): unknown {
  const root: unknown = structuredClone(document);
  for (const { op, path, value } of patch) {
    const parts = path.slice(1).split('/');
    const last = parts.pop() ?? '';
    let parent: unknown = root;
    for (const part of parts)
      parent = Reflect.get(parent as object, Array.isArray(parent) ? Number(part) : part);
    if (Array.isArray(parent)) {
      const index = last === '-' ? parent.length : Number(last);
      if (op === 'remove') parent.splice(index, 1);
      else if (op === 'add') parent.splice(index, 0, structuredClone(value));
      else parent[index] = structuredClone(value);
    } else if (op === 'remove') Reflect.deleteProperty(parent as object, last);
    else Reflect.set(parent as object, last, structuredClone(value));
  }
  return root;
}
/* oxlint-enable typescript/no-unsafe-type-assertion */

function stepFor(message: string): Step {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the script's own step shape
  const found = (rehearsalSteps() as Step[]).find(
    (step) =>
      (step.when.attempt ?? 0) === 0 &&
      step.when.includes.every((phrase) => message.toLowerCase().includes(phrase.toLowerCase())),
  );
  if (found === undefined) throw new Error(`no step answers ${message}`);
  return found;
}

const answer = (message: string, base: unknown = blank): unknown =>
  applyPatch(base, stepFor(message).reply.patch);

function problems(plan: unknown): string[] {
  return checkPlan({ plan, catalog, contract })
    .diagnostics.filter((d) => d.severity === 'error')
    .map((d) => `${d.code} ${d.pointer}: ${d.message}`);
}

describe('M5′ rehearsal script', () => {
  it.each(['equipment', 'issues', 'quality', 'team', 'compliance'] as const)(
    'drafts %s from a blank plan as a valid plan',
    (feature) => {
      expect(problems(answer(ASK[feature]))).toEqual([]);
    },
  );

  it('adds a board to the issues and a guard to compliance, both valid', () => {
    expect(problems(answer(ASK.board, answer(ASK.issues)))).toEqual([]);
    expect(problems(answer(ASK.guard, answer(ASK.compliance)))).toEqual([]);
  });

  it('retitles equipment validly; the asset tag is a schema change the checker accepts', () => {
    expect(problems(answer(ASK.retitle, answer(ASK.equipment)))).toEqual([]);
    // Valid on its own; on a published collection Studio's storage rules refuse it (the repair
    // step explains), so it never reaches the publish policy.
    expect(problems(answer(ASK.breaking, answer(ASK.equipment)))).toEqual([]);
  });
});
