/**
 * The plan checker's guards (ADR-0022): deny-only rules at authorable guard hooks, over fields of
 * the hook's input schema as the catalog carries it. Like every check, it reads only the catalog
 * and the contract, never feature names.
 *
 * Codes (`error`):
 *
 * - `plan.empty`: the plan has neither pages nor guards
 * - `plan.guard.mixed`: guards together with pages or collections (one bundle recipe per plan
 *   for now: a guard plan is compiled, a page plan passes through declared)
 * - `plan.guard.unavailable`: the hook is not in the catalog or not authorable;
 *   `plan.guard.not_a_guard`: the contract's hook is not a `guard` that fails closed (`deny`)
 * - `plan.guard.rule_id`: two rules of one guard share an id
 * - `plan.guard.field_unknown`: a pointer names no member of the hook input
 * - `plan.guard.condition_type`: the comparison does not fit the field (`equals` with a literal of
 *   another type, a number bound on a non-number, `count` on a non-array)
 * - `plan.guard.condition_value`: `equals` with a value the field never has (enum, const)
 * - `plan.guard.condition_depth`: conditions nested deeper than {@link MAX_GUARD_DEPTH}
 * - `plan.guard.message_placeholder`: `{count:<pointer>}` in a message that is not an array field
 */

import type { FeaturePlan, PlanCondition, PlanGuard } from '@eachform/protocol';

import type { CheckContext } from './check-support.ts';
import { list, pointerSegment } from './check-support.ts';
import type { JsonType } from './schema-types.ts';
import { allowedValues, propertyNames, schemaAt, typesOf } from './schema-types.ts';

/** Deepest condition nesting a plan may use (a condition directly in a rule is depth 1). */
export const MAX_GUARD_DEPTH = 4;

/** The comparators of field and count conditions. */
const COMPARATORS = ['equals', 'atLeast', 'atMost', 'greaterThan', 'lessThan'] as const;

const PLACEHOLDER = /\{count:([^}]*)\}/g;

const PREDICATES =
  '`all`/`any` of conditions, `field` with one of `equals`, `atLeast`, `atMost`, `greaterThan`, `lessThan`, `count` (array length) with one of the same, or `present`';

/** What one guard's checks share. */
interface GuardScope {
  readonly ctx: CheckContext;
  readonly hook: string;
  /** The hook's input schema (the root for `$ref`s). */
  readonly schema: unknown;
  /** Every member pointer of the input, sorted (for "instead" hints). */
  readonly fields: readonly string[];
}

/** `/a/b` → `a.b` (the checker's schema paths). */
const pathOf = (pointer: string): string => pointer.slice(1).split('/').join('.');

/** Every member pointer of an object schema, depth-first, at most `depth` levels. */
function memberPointers(schema: unknown, root: unknown, prefix = '', depth = 4): string[] {
  if (depth === 0) return [];
  const pointers: string[] = [];
  for (const name of propertyNames(schema, root)) {
    const pointer = `${prefix}/${name}`;
    pointers.push(
      pointer,
      ...memberPointers(schemaAt(root, pathOf(pointer)), root, pointer, depth - 1),
    );
  }
  return pointers;
}

/** Whether the plan has pages, collections and guards: the recipe checks. */
function checkShape(ctx: CheckContext): boolean {
  const { plan, report } = ctx;
  const pages = Object.keys(plan.pages).length > 0;
  const guards = plan.guards !== undefined;
  if (!pages && !guards) {
    report(
      'plan.empty',
      '/pages',
      'the plan has no pages and no guards, so it would build an empty feature',
      'Add at least one page (`pages`) or one guard (`guards`).',
    );
  }
  if (guards && (pages || plan.collections !== undefined)) {
    report(
      'plan.guard.mixed',
      '/guards',
      'a plan with guards cannot also have pages or collections yet: guards are compiled, pages pass through as declared',
      'Put the guards in a plan of their own (its own feature), with `pages: {}` and no `collections`.',
    );
  }
  return guards;
}

/** Every guard of the plan, in hook order. */
export function checkGuards(ctx: CheckContext): void {
  if (!checkShape(ctx)) return;
  const guards: NonNullable<FeaturePlan['guards']> = ctx.plan.guards ?? {};
  for (const [hook, guard] of Object.entries(guards).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (guard === undefined) continue;
    const at = `/guards/${pointerSegment(hook)}`;
    const scope = guardScope(ctx, hook, at);
    if (scope) checkRules(scope, guard, at);
  }
}

/** The hook's scope, or `undefined` (reported) when the hook cannot carry plan rules. */
function guardScope(ctx: CheckContext, hook: string, at: string): GuardScope | undefined {
  const { report } = ctx;
  const id = `hook:${hook}`;
  const capability = ctx.capability(id);
  if (!capability?.authorable) {
    report(
      'plan.guard.unavailable',
      at,
      capability
        ? `hook \`${hook}\` is not offered to feature plans${ctx.reasonFor(id)}`
        : `the catalog has no hook \`${hook}\``,
      `Use an authorable hook: ${list(ctx.authorable('hook'))}.`,
    );
    return undefined;
  }
  const declared = ctx.contract.hooks[hook];
  if (declared?.mode !== 'guard' || declared.failurePolicy !== 'deny') {
    report(
      'plan.guard.not_a_guard',
      at,
      `hook \`${hook}\` is not a guard that blocks on failure in the contract`,
      `Use a guard hook: ${list(ctx.authorable('hook'))}.`,
    );
    return undefined;
  }
  const schema = ctx.schemaOf(capability, 'input');
  return { ctx, hook, schema, fields: memberPointers(schema, schema) };
}

function checkRules(scope: GuardScope, guard: PlanGuard, at: string): void {
  const { report } = scope.ctx;
  const ids = new Set<string>();
  for (const [index, rule] of guard.rules.entries()) {
    const ruleAt = `${at}/rules/${index}`;
    if (ids.has(rule.id)) {
      report(
        'plan.guard.rule_id',
        `${ruleAt}/id`,
        `rule id \`${rule.id}\` is used twice in this guard`,
        'Give every rule of a guard its own id (ids are stable across refinements).',
      );
    }
    ids.add(rule.id);
    if (rule.when !== undefined) checkCondition(scope, rule.when, `${ruleAt}/when`, 1);
    checkCondition(scope, rule.require, `${ruleAt}/require`, 1);
    checkMessage(scope, rule.deny.message, `${ruleAt}/deny/message`);
  }
}

/** The field's schema, or `undefined` (reported) when the pointer names no input member. */
function field(scope: GuardScope, pointer: string, at: string): unknown {
  const schema = schemaAt(scope.schema, pathOf(pointer));
  if (schema === undefined) {
    const shown = scope.fields.slice(0, 24);
    scope.ctx.report(
      'plan.guard.field_unknown',
      at,
      `\`${pointer}\` is not a field of the \`${scope.hook}\` input`,
      `Point at one of its fields: ${list(shown)}${scope.fields.length > shown.length ? ', …' : ''}.`,
    );
  }
  return schema;
}

const describeTypes = (types: ReadonlySet<JsonType>): string => [...types].join(' or ');

function checkCondition(
  scope: GuardScope,
  condition: PlanCondition,
  at: string,
  depth: number,
): void {
  const { report } = scope.ctx;
  if (depth > MAX_GUARD_DEPTH) {
    report(
      'plan.guard.condition_depth',
      at,
      `conditions are nested deeper than ${MAX_GUARD_DEPTH} levels`,
      'Flatten the condition: `all` inside `all` (or `any` inside `any`) is one `all` (`any`).',
    );
    return;
  }
  if ('all' in condition || 'any' in condition) {
    const [member, items] = 'all' in condition ? ['all', condition.all] : ['any', condition.any];
    for (const [index, item] of items.entries()) {
      checkCondition(scope, item, `${at}/${member}/${index}`, depth + 1);
    }
    return;
  }
  if ('present' in condition) {
    field(scope, condition.present, `${at}/present`);
    return;
  }
  const isCount = 'count' in condition;
  const pointer = isCount ? condition.count : condition.field;
  const schema = field(scope, pointer, `${at}/${isCount ? 'count' : 'field'}`);
  if (schema === undefined) return;
  const comparator = COMPARATORS.find((name) => Object.hasOwn(condition, name)) ?? 'equals';
  const bound: unknown = Reflect.get(condition, comparator);
  const types = typesOf(schema, scope.schema);
  if (types === undefined) return; // cannot prove a mismatch
  const mismatch = (needs: string, alternative: string): void => {
    report(
      'plan.guard.condition_type',
      `${at}/${comparator}`,
      `\`${pointer}\` is ${describeTypes(types)}, but ${needs}`,
      alternative,
    );
  };
  if (isCount) {
    if (!types.has('array')) {
      mismatch('`count` needs an array', `Compare the field itself (${PREDICATES}).`);
    }
    return;
  }
  if (comparator !== 'equals') {
    if (!types.has('integer') && !types.has('number')) {
      mismatch(`\`${comparator}\` needs a number`, 'Use `equals` for strings and booleans.');
    }
    return;
  }
  const literal =
    typeof bound === 'boolean' ? 'boolean' : typeof bound === 'string' ? 'string' : 'integer';
  const fitsType = types.has(literal) || (literal === 'integer' && types.has('number'));
  if (!fitsType) {
    mismatch(`\`equals\` is given a ${literal}`, `Compare with a ${describeTypes(types)} value.`);
    return;
  }
  const allowed = allowedValues(schema, scope.schema);
  if (allowed && !allowed.includes(bound)) {
    report(
      'plan.guard.condition_value',
      `${at}/equals`,
      `\`${pointer}\` is never ${JSON.stringify(bound)}`,
      `Use one of: ${allowed.map((value) => JSON.stringify(value)).join(', ')}.`,
    );
  }
}

/** `{count:<pointer>}` placeholders name array fields. */
function checkMessage(scope: GuardScope, message: string, at: string): void {
  for (const match of message.matchAll(PLACEHOLDER)) {
    const pointer = match[1] ?? '';
    const schema = /^(\/[A-Za-z][A-Za-z0-9_]*){1,8}$/.test(pointer)
      ? schemaAt(scope.schema, pathOf(pointer))
      : undefined;
    const types = schema === undefined ? undefined : typesOf(schema, scope.schema);
    if (!types?.has('array')) {
      const arrays = scope.fields.filter((candidate) =>
        typesOf(schemaAt(scope.schema, pathOf(candidate)), scope.schema)?.has('array'),
      );
      scope.ctx.report(
        'plan.guard.message_placeholder',
        at,
        `\`{count:${pointer}}\` does not name an array field of the \`${scope.hook}\` input`,
        `Count an array field (${list(arrays)}), or write the text without the placeholder.`,
      );
    }
  }
}
