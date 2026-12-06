/**
 * The JSON Schema (2020-12) of an operation batch, `opsVersion` 1: for a model's tool definition
 * (`plan_apply`) and for reviewers. Generated from the member table (`members.ts`) that the parser
 * enforces, with the plan parts referring to the self-contained FeaturePlan schema's definitions
 * (`schema-bundle.ts`), so it is self-contained too and never maintained by hand. The parser stays
 * the authority at run time (it also checks things a model API's structured mode would not, such
 * as string lengths); a test keeps the two in agreement.
 */

import { digestJson } from '@eachform/protocol';

import { selfContainedPlanSchema } from '../schema-bundle.ts';
import type { BundledSchema } from '../schema-bundle.ts';
import { OP_MEMBERS, OP_SUMMARIES } from './members.ts';
import type { MemberKind, MemberSpec } from './members.ts';
import { MAX_BATCH_OPS, OPS_VERSION, PLAN_OP_KINDS } from './types.ts';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const ref = (pointer: string): Json => ({ $ref: `#/$defs/${pointer}` });

const KIND_SCHEMAS: Readonly<Record<MemberKind, Json>> = {
  pageId: ref('common.pageId'),
  viewId: ref('viewId'),
  collectionName: ref('common.collectionName'),
  fieldName: ref('common.fieldName'),
  stepId: ref('stepId'),
  inputName: ref('resourceSource/properties/input/propertyNames'),
  label: ref('label'),
  pageTitle: ref('common.pageTitle'),
  description: ref('common.description'),
  semver: ref('common.semver'),
  choiceValue: { type: 'string', minLength: 1, maxLength: 64 },
  roles: ref('common.pageAudience/properties/roles'),
  boolean: { type: 'boolean' },
  indexes: ref('collection/properties/indexes'),
  permissions: ref('featurePlan/properties/permissions'),
  limit: ref('collectionView/properties/limit'),
  sort: ref('collectionView/properties/sort'),
  collection: ref('collection'),
  fieldSchema: ref('feature-storage.fieldSchema'),
  page: ref('page'),
  view: ref('view'),
  viewFields: ref('collectionView/properties/fields'),
  where: ref('collectionView/properties/where'),
  afterSave: ref('afterSave'),
  link: ref('link'),
  step: ref('step'),
  stepBinding: ref('stepBinding'),
  navigation: ref('common.navigationEntry'),
  plan: ref('featurePlan'),
  viewRef: ref('viewRef'),
  viewRefs: { type: 'array', minItems: 1, maxItems: 8, items: ref('viewRef') },
  summaryTiles: ref('summaryView/properties/tiles'),
  summaryGroups: ref('summaryView/properties/groups'),
  boardOptions: ref('boardView/properties/options'),
  boardMoves: { anyOf: [ref('boardView/properties/moves'), { type: 'array', maxItems: 0 }] },
  columnLimit: ref('boardView/properties/columnLimit'),
  conditionRule: { enum: ['visibleWhen', 'requiredWhen'] },
  condition: ref('recordCondition'),
  computation: ref('computation'),
  regionName: ref('common.primitiveName'),
  region: ref('region'),
  menuName: ref('common.primitiveName'),
  menuProfile: ref('common.menuProfile'),
};

function memberSchema(spec: MemberSpec): Json {
  const schema = KIND_SCHEMAS[spec.kind];
  return spec.nullable === true ? { anyOf: [schema, { type: 'null' }] } : schema;
}

let bundled: BundledSchema | undefined;

/** The self-contained batch schema and its canonical digest (computed once). */
export function planOpsSchema(): BundledSchema {
  bundled ??= build();
  return bundled;
}

function build(): BundledSchema {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the bundle is generated JSON
  const plan = selfContainedPlanSchema().schema as Readonly<Record<string, Json>>;
  const { $defs: planDefs, $schema: _schema, ...planRoot } = plan;
  const opDefs: Record<string, Json> = {};
  for (const kind of PLAN_OP_KINDS) {
    const members = OP_MEMBERS[kind];
    const required = Object.entries(members)
      .filter(([, spec]) => spec.optional !== true)
      .map(([name]) => name);
    opDefs[`op.${kind}`] = {
      title: kind,
      description: OP_SUMMARIES[kind],
      type: 'object',
      additionalProperties: false,
      required: ['op', ...required],
      properties: {
        op: { const: kind },
        ...Object.fromEntries(
          Object.entries(members).map(([name, spec]) => [name, memberSchema(spec)]),
        ),
      },
    };
  }
  const defs: Record<string, Json> = {
    ...(planDefs !== null && typeof planDefs === 'object' && !Array.isArray(planDefs)
      ? planDefs
      : {}),
    featurePlan: planRoot,
    viewRef: {
      title: 'ViewRef',
      description: 'A view by stable ID: its page id and its view id (a single `view` is `view`).',
      type: 'object',
      additionalProperties: false,
      required: ['page', 'view'],
      properties: { page: ref('common.pageId'), view: ref('viewId') },
    },
    planOp: { oneOf: PLAN_OP_KINDS.map((kind) => ref(`op.${kind}`)) },
    ...opDefs,
  };
  const schema: Record<string, Json> = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'PlanOpBatch',
    description:
      'A batch of plan operations (ADR-0029), applied atomically to a FeaturePlanV1 draft. Operations address stable IDs (collection and field names, page ids, view ids, step ids), never labels or positions.',
    type: 'object',
    additionalProperties: false,
    required: ['opsVersion', 'ops'],
    properties: {
      opsVersion: { const: OPS_VERSION },
      ops: { type: 'array', minItems: 1, maxItems: MAX_BATCH_OPS, items: ref('planOp') },
    },
    $defs: defs,
  };
  return { schema, digest: digestJson(schema) };
}
