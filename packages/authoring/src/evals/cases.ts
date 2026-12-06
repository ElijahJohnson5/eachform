/**
 * The eval data: cases (`packages/authoring/evals/cases.json`), the scripted answers CI uses
 * (`packages/authoring/evals/scripted.json`), and the bases cases start from (the reference
 * app's plans, as installed, or a blank feature). Parsed with light shape checks: the data is
 * ours, but a typo must fail loudly rather than pass a case vacuously.
 */

import { readFileSync } from 'node:fs';

import { digestJson } from '@eachform/protocol';
import type { FeaturePlan } from '@eachform/protocol';

import { blankPlan } from '../ops/blank.ts';
import { normalizePlan } from '../ops/normalize.ts';
import { catalog, contract, plans } from '../test-fixtures.ts';
import { EVAL_CATEGORIES } from './types.ts';
import type { Assertion, EvalAnswer, EvalBase, EvalCase } from './types.ts';

export { catalog, contract };

const data = new URL('../../evals/', import.meta.url);

const readData = (name: string): unknown => JSON.parse(readFileSync(new URL(name, data), 'utf8'));

const BASES: readonly EvalBase[] = [
  'equipment-management',
  'customer-issue-tracking',
  'scheduled-jobs',
  'blank',
];

const ASSERTION_KINDS: ReadonlySet<string> = new Set<Assertion['kind']>([
  'unchanged',
  'labelIncludes',
  'newFields',
  'newFieldShown',
  'fieldShown',
  'fieldDisplay',
  'fieldExists',
  'enumGrows',
  'choiceLabelIncludes',
  'audience',
  'navigation',
  'pageTitleIncludes',
  'pageCount',
  'collectionCount',
  'page',
  'collection',
  'filter',
  'limit',
  'sort',
  'link',
  'viewOrder',
  'viewLabelIncludes',
  'firstField',
  'descriptionIncludes',
  'permissionsUnchanged',
  'summary',
  'summaryTile',
  'board',
  'region',
  'menu',
  'condition',
  'computed',
  'afterSave',
]);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

/** Parses the cases file; throws naming the first malformed case. */
export function parseCases(value: unknown): EvalCase[] {
  if (!Array.isArray(value)) throw new TypeError('cases must be a list');
  const ids = new Set<string>();
  return value.map((item: unknown, index): EvalCase => {
    const where = `case ${index}`;
    if (!isRecord(item) || typeof item['id'] !== 'string' || ids.has(item['id'])) {
      throw new TypeError(`${where}: needs a unique id`);
    }
    ids.add(item['id']);
    const expected = item['expect'];
    const valid =
      oneOf(item['category'], EVAL_CATEGORIES) &&
      oneOf(item['base'], BASES) &&
      typeof item['request'] === 'string' &&
      isRecord(expected) &&
      oneOf(expected['outcome'], ['applied', 'clarify', 'unsupported'] as const) &&
      Array.isArray(expected['assert']) &&
      expected['assert'].every(
        (assertion: unknown) =>
          isRecord(assertion) &&
          typeof assertion['kind'] === 'string' &&
          ASSERTION_KINDS.has(assertion['kind']),
      ) &&
      (item['setup'] === undefined || Array.isArray(item['setup'])) &&
      (item['place'] === undefined || typeof item['place'] === 'string');
    if (!valid) throw new TypeError(`${where} (${item['id']}): malformed`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape checked above; assertion members are checked when evaluated
    return item as unknown as EvalCase;
  });
}

/** Parses the scripted answers (case id → answer); throws naming the first malformed answer. */
export function parseAnswers(value: unknown): ReadonlyMap<string, EvalAnswer> {
  if (!isRecord(value)) throw new TypeError('scripted answers must be an object');
  const answers = new Map<string, EvalAnswer>();
  for (const [id, answer] of Object.entries(value)) {
    const valid =
      isRecord(answer) &&
      ((answer['outcome'] === 'applied' && Array.isArray(answer['batches'])) ||
        (answer['outcome'] === 'clarify' &&
          oneOf(answer['about'], ['role', 'value', 'other'] as const) &&
          Array.isArray(answer['options'])) ||
        answer['outcome'] === 'unsupported');
    if (!valid) throw new TypeError(`scripted answer ${id}: malformed`);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape checked above; batches are parsed by parsePlanOps
    answers.set(id, answer as unknown as EvalAnswer);
  }
  return answers;
}

export const loadCases = (): EvalCase[] => parseCases(readData('cases.json'));
export const loadAnswers = (): ReadonlyMap<string, EvalAnswer> =>
  parseAnswers(readData('scripted.json'));

const pins = { catalog: digestJson(catalog), contract: digestJson(contract) };
const reference: Readonly<Record<Exclude<EvalBase, 'blank'>, number>> = {
  'equipment-management': 0,
  'customer-issue-tracking': 1,
  'scheduled-jobs': 2,
};

/** The draft a case starts from and the published revision (`null` for a blank feature). */
export function baseOf(base: EvalBase): {
  readonly plan: FeaturePlan;
  readonly published: FeaturePlan | null;
} {
  if (base === 'blank') return { plan: blankPlan('my-feature', pins), published: null };
  const plan = plans[reference[base]];
  if (plan === undefined) throw new Error(`no reference plan for ${base}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference plans pass the checker (reference-plans.test.ts)
  const installed = normalizePlan(plan as FeaturePlan);
  return { plan: installed, published: installed };
}
