/**
 * The plan checker's view links (ADR-0016): a link names one of the plan's pages, and its context
 * binds route-context fields of that page's surface to values of the linking view.
 */

import type { PlanBinding, PlanLink } from '@eachform/protocol';

import { bindingKind } from './binding.ts';
import type { CheckContext, ValueTypes } from './check-support.ts';
import { checkLiteral, list, pointerSegment } from './check-support.ts';
import { isPanelSurface } from './panels.ts';
import { fits, propertyNames, schemaAt, typesOf } from './schema-types.ts';

/**
 * Links of the view at `vat`: the target page exists, and its context names fields of its
 * surface. `checkValue` checks a non-literal binding as a value of the linking view.
 */
export function checkLinks(
  ctx: CheckContext,
  links: readonly PlanLink[] | undefined,
  vat: string,
  checkValue: (binding: PlanBinding, at: string) => ValueTypes,
): void {
  for (const [index, link] of (links ?? []).entries()) {
    checkLink(ctx, link, `${vat}/links/${index}`, checkValue);
  }
}

/** One link at `at` (see {@link checkLinks}). */
export function checkLink(
  ctx: CheckContext,
  link: PlanLink,
  at: string,
  checkValue: (binding: PlanBinding, at: string) => ValueTypes,
): void {
  const { plan, report } = ctx;
  const target = plan.pages[link.page];
  if (target === undefined) {
    report(
      'plan.link.unknown_page',
      `${at}/page`,
      `the plan has no page \`${link.page}\``,
      `Link to one of the plan's pages: ${list(Object.keys(plan.pages).toSorted())}.`,
    );
    return;
  }
  if (isPanelSurface(ctx.catalog, target.surface)) {
    report(
      'plan.link.panel',
      `${at}/page`,
      `page \`${link.page}\` is a panel on a page of the app, which has no address to link to`,
      'Link to a page on a page surface instead.',
    );
    return;
  }
  const targetSurface = ctx.capability(`pageSurface:${target.surface}`);
  const targetContext = targetSurface?.authorable
    ? ctx.schemaOf(targetSurface, 'context')
    : undefined;
  for (const [name, binding] of Object.entries(link.context ?? {})) {
    if (binding === undefined) continue;
    const bindingAt = `${at}/context/${pointerSegment(name)}`;
    const field = schemaAt(targetContext, name);
    if (targetContext !== undefined && !field) {
      report(
        'plan.link.context',
        bindingAt,
        `page \`${link.page}\` (surface \`${target.surface}\`) has no route context field \`${name}\``,
        `Pass one of its context fields: ${list(propertyNames(targetContext))}.`,
      );
      continue;
    }
    const bound = bindingKind(binding);
    if (bound.kind === 'const') {
      if (field)
        checkLiteral(bound.value, field, targetContext, bindingAt, `context \`${name}\``, report);
      continue;
    }
    const types = checkValue(binding, bindingAt);
    if (field && types && !fits(types, typesOf(field, targetContext))) {
      report(
        'plan.binding.type_mismatch',
        bindingAt,
        `the bound value does not have the type context \`${name}\` of page \`${link.page}\` needs`,
        'Bind a value of the context field’s type, or a literal.',
      );
    }
  }
}
