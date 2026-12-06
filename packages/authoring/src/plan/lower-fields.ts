// Bindings, fields and links of lowered views (shared by `lower.ts` and the view lowerings
// beside it): how a plan binding becomes a UI-tree expression in a view's scope, the node showing
// a view's displayed fields, and a view's links to other pages of the plan.

import type {
  DisplayField,
  FeaturePlan,
  PlanBinding,
  PlanCollection,
  PlanLink,
} from '@eachform/protocol';

import { bindingKind, isComputedValue } from './binding.ts';
import { binderAt, computedFormat, lowerComputation, lowerCondition } from './expression-lower.ts';
import { choiceFormat, displayFormat } from './kind-lower.ts';
import type { ReferenceSource } from './references.ts';

/**
 * How bindings of one view lower: output or record fields under `prefix` (`item`, or
 * `data.<key>`), and whether they are record bodies (`<prefix>.body.<path>`).
 */
export interface Scope {
  readonly prefix: string;
  readonly record: boolean;
  /** The record schema's properties, for the `format` of kinded fields (record scopes). */
  readonly properties?: PlanCollection['record']['properties'];
  /** The source the page reads `entity` references through (registers it on the page). */
  readonly reference?: (entity: string) => ReferenceSource;
  /**
   * The `format` of a shown host output field at a dotted path (resource scopes): a host choice
   * reads by the provider's labels (`host-choices.ts`); any other field has none.
   */
  readonly hostFormat?: (path: string) => unknown;
}

/** The `format` of a shown output field of a host resource, if it has one. */
function hostFieldFormat(binding: PlanBinding, scope: Scope): unknown {
  const bound = bindingKind(binding);
  return bound.kind === 'field' && !scope.record ? scope.hostFormat?.(bound.path) : undefined;
}

export function expression(binding: PlanBinding, scope: Scope): unknown {
  const bound = bindingKind(binding);
  if (bound.kind === 'const') return bound.value;
  if (bound.kind === 'context') return { bind: `slot.${bound.path}` };
  if (bound.kind === 'record') return { bind: `${scope.prefix}.${bound.name}` };
  return { bind: `${scope.prefix}${scope.record ? '.body' : ''}.${bound.path}` };
}

/** An input value (resource input, query value, record id, anchor): literal or `slot.*`. */
export function inputExpression(binding: PlanBinding): unknown {
  return expression(binding, { prefix: 'data', record: false });
}

/**
 * The binding a board card's field shows (ADR-0038): the checker keeps cards to record fields
 * without computed values or conditions, so anything else is a plan that was not checked.
 */
export function cardBinding(field: DisplayField): PlanBinding {
  if (isComputedValue(field.value) || field.visibleWhen !== undefined) {
    throw new Error('a card shows record fields only (check the plan first)');
  }
  return field.value;
}

/** One board card field as a key-value row, with its format (field kinds, labelled choices). */
export function keyValueItem(field: DisplayField, scope: Scope): Record<string, unknown> {
  const shown = cardBinding(field);
  const value = expression(shown, scope);
  const format =
    (scope.record && scope.properties !== undefined
      ? displayFormat(shown, scope.properties, scope.reference)
      : undefined) ?? choiceFormat(field.options);
  return { label: field.label, value, ...(format === undefined ? {} : { format }) };
}

/** The node showing `fields` with bindings in `scope`. */
export function fieldsNode(fields: readonly DisplayField[], scope: Scope): unknown {
  const children: unknown[] = [];
  let rows: unknown[] = [];
  const flush = (): void => {
    if (rows.length > 0) children.push({ type: 'keyValue', items: rows });
    rows = [];
  };
  const bind = binderAt(scope.prefix, scope.record);
  for (const field of fields) {
    // Computed values and conditions (ADR-0037): `expression-lower.ts`.
    const shown = field.value;
    const computed = isComputedValue(shown)
      ? lowerComputation(shown.compute, bind, scope.properties ?? {})
      : undefined;
    const binding = isComputedValue(shown) ? undefined : shown;
    const value = binding === undefined ? computed?.expression : expression(binding, scope);
    const when =
      field.visibleWhen === undefined ? undefined : lowerCondition(field.visibleWhen, bind.field);
    if (field.display === 'badge') {
      flush();
      const node = {
        type: 'stack',
        gap: 'sm',
        children: [
          { type: 'text', value: field.label, tone: 'muted' },
          { type: 'badge', value },
        ],
      };
      // oxlint-disable-next-line unicorn/no-thenable -- a UI tree `when` node
      children.push(when === undefined ? node : { type: 'when', test: when, then: node });
    } else {
      const format =
        binding === undefined
          ? computed && computedFormat(computed.type)
          : ((scope.record && scope.properties !== undefined
              ? displayFormat(binding, scope.properties, scope.reference)
              : undefined) ??
            choiceFormat(field.options) ??
            hostFieldFormat(binding, scope));
      rows.push({
        label: field.label,
        value,
        ...(format === undefined ? {} : { format }),
        ...(when === undefined ? {} : { when }),
      });
    }
  }
  flush();
  return children.length === 1 ? children[0] : { type: 'stack', gap: 'sm', children };
}

/** A `link` node to the page `link` opens, its context bound in `scope`. */
export function linkNode(
  link: PlanLink,
  scope: Scope,
  plan: FeaturePlan | undefined,
): { type: 'link'; label: string; page: string; context?: Record<string, unknown> } {
  const target = plan?.pages[link.page];
  if (!target) throw new Error(`link to unknown page ${link.page} (check the plan first)`);
  const context = Object.fromEntries(
    Object.entries(link.context ?? {}).flatMap(([name, binding]) =>
      binding === undefined ? [] : [[name, expression(binding, scope)]],
    ),
  );
  return {
    type: 'link',
    label: link.label,
    page: target.slug,
    ...(Object.keys(context).length > 0 ? { context } : {}),
  };
}

/**
 * `node` followed by its links (bindings in `scope`), or `node` alone without links. A link with
 * a `shownWhen` test (writable anchors, ADR-0039) is shown only where it holds.
 */
export function withLinks(
  node: unknown,
  links: readonly PlanLink[] | undefined,
  scope: Scope,
  plan: FeaturePlan | undefined,
  shownWhen?: (link: PlanLink) => unknown,
): unknown {
  if (links === undefined || links.length === 0) return node;
  const linkNodes = links.map((link) => {
    const shown = linkNode(link, scope, plan);
    const test = shownWhen?.(link);
    // oxlint-disable-next-line unicorn/no-thenable -- a UI tree `when` node
    return test === undefined ? shown : { type: 'when', test, then: shown };
  });
  return { type: 'stack', gap: 'sm', children: [node, ...linkNodes] };
}
