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

import { bindingKind } from './binding.ts';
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

/** One displayed field as a key-value row, with its format (field kinds, labelled choices). */
export function keyValueItem(field: DisplayField, scope: Scope): Record<string, unknown> {
  const value = expression(field.value, scope);
  const format =
    (scope.record && scope.properties !== undefined
      ? displayFormat(field.value, scope.properties, scope.reference)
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
  for (const field of fields) {
    if (field.display === 'badge') {
      const value = expression(field.value, scope);
      flush();
      children.push({
        type: 'stack',
        gap: 'sm',
        children: [
          { type: 'text', value: field.label, tone: 'muted' },
          { type: 'badge', value },
        ],
      });
    } else {
      rows.push(keyValueItem(field, scope));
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

/** `node` followed by its links (bindings in `scope`), or `node` alone without links. */
export function withLinks(
  node: unknown,
  links: readonly PlanLink[] | undefined,
  scope: Scope,
  plan: FeaturePlan | undefined,
): unknown {
  if (links === undefined || links.length === 0) return node;
  const linkNodes = links.map((link) => linkNode(link, scope, plan));
  return { type: 'stack', gap: 'sm', children: [node, ...linkNodes] };
}
