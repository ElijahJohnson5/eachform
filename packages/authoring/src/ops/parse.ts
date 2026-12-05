/**
 * Parsing an operation batch from untrusted input (a model's tool call, a browser's edit request).
 * Strict: a batch is exactly `{ opsVersion: 1, ops: [...] }` with 1 to `MAX_BATCH_OPS` operations,
 * each with a known `op`, every required member, no unknown member, and every member valid where
 * it goes in a plan (`members.ts`, checked against the protocol's `feature-plan` schema). Problems
 * name the operation and member and say what is allowed, so a model can repair them.
 */

import { MAX_PLAN_BYTES } from '../result.ts';
import { memberProblems, OP_MEMBERS } from './members.ts';
import { MAX_BATCH_OPS, OPS_VERSION, PLAN_OP_KINDS } from './types.ts';
import type { OpProblem, PlanOpBatch, PlanOpKind } from './types.ts';

export type ParsedOps =
  | { readonly ok: true; readonly batch: PlanOpBatch }
  | { readonly ok: false; readonly problems: readonly OpProblem[] };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isKind = (value: unknown): value is PlanOpKind =>
  typeof value === 'string' && (PLAN_OP_KINDS as readonly string[]).includes(value);

function problem(
  op: number | null,
  pointer: string,
  message: string,
  alternative: string,
): OpProblem {
  return { op, code: 'ops.parse', severity: 'error', pointer, message, alternative };
}

/** Problems of one operation at `ops[index]`. */
function opProblems(value: unknown, index: number): OpProblem[] {
  const at = `/ops/${index}`;
  if (!isRecord(value)) {
    return [problem(index, at, 'an operation must be an object', 'Write { "op": <kind>, … }.')];
  }
  const kind = value['op'];
  if (!isKind(kind)) {
    return [
      problem(
        index,
        `${at}/op`,
        `unknown operation ${JSON.stringify(kind ?? null)}`,
        `Use one of: ${PLAN_OP_KINDS.join(', ')}.`,
      ),
    ];
  }
  const members = OP_MEMBERS[kind];
  const out: OpProblem[] = [];
  for (const name of Object.keys(value)) {
    if (name !== 'op' && !Object.hasOwn(members, name)) {
      out.push(
        problem(
          index,
          `${at}/${name}`,
          `${kind} has no member \`${name}\``,
          `Remove it; ${kind} takes ${Object.keys(members).join(', ') || 'nothing else'}.`,
        ),
      );
    }
  }
  for (const [name, spec] of Object.entries(members)) {
    const member = value[name];
    if (!Object.hasOwn(value, name) || member === undefined) {
      if (spec.optional !== true) {
        out.push(problem(index, at, `${kind} needs \`${name}\``, `Add \`${name}\`.`));
      }
      continue;
    }
    if (member === null && spec.nullable === true) continue;
    for (const found of memberProblems(spec.kind, member)) {
      out.push(
        problem(
          index,
          `${at}/${name}${found.pointer}`,
          `${name}${found.pointer}: ${found.message}`,
          found.alternative,
        ),
      );
    }
  }
  return out;
}

/** The UTF-8 size of `value` as JSON (unbounded when it is not JSON). */
function byteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Parses a batch. Never throws for bad input: problems come back instead. */
export function parsePlanOps(value: unknown): ParsedOps {
  if (!isRecord(value) || Object.keys(value).toSorted().join(',') !== 'ops,opsVersion') {
    return {
      ok: false,
      problems: [
        problem(
          null,
          '',
          'a batch must be exactly { opsVersion, ops }',
          `Write { "opsVersion": ${OPS_VERSION}, "ops": [ … ] }.`,
        ),
      ],
    };
  }
  if (value['opsVersion'] !== OPS_VERSION) {
    return {
      ok: false,
      problems: [
        problem(
          null,
          '/opsVersion',
          `opsVersion ${JSON.stringify(value['opsVersion'])} is not supported`,
          `Use opsVersion ${OPS_VERSION}.`,
        ),
      ],
    };
  }
  const ops = value['ops'];
  if (!Array.isArray(ops) || ops.length === 0 || ops.length > MAX_BATCH_OPS) {
    return {
      ok: false,
      problems: [
        problem(
          null,
          '/ops',
          `ops must be a list of 1 to ${MAX_BATCH_OPS} operations`,
          'Send at least one operation; split long changes into several batches.',
        ),
      ],
    };
  }
  if (byteLength(value) > MAX_PLAN_BYTES * 2) {
    return {
      ok: false,
      problems: [
        problem(
          null,
          '',
          `a batch is at most ${MAX_PLAN_BYTES * 2} bytes`,
          'Send smaller batches.',
        ),
      ],
    };
  }
  const problems = ops.flatMap((op: unknown, index) => opProblems(op, index));
  if (problems.length > 0) return { ok: false, problems };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every operation and member was validated above
  return { ok: true, batch: structuredClone(value) as unknown as PlanOpBatch };
}
