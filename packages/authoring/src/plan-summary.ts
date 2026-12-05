/**
 * A short text outline of a draft plan for the model (experience plan §8.3): what `plan_apply`
 * returns after a batch and what the tool brief starts from. It names stable IDs (page, view,
 * collection and field ids) next to titles and labels, so the model can address them in its next
 * operations without reading the whole plan. `plan_read` gives the exact JSON.
 */

import type { FeaturePlan, PlanView } from '@eachform/protocol';

import { viewIdOf, viewsOf } from './ops/access.ts';

/** Longest outline (characters); the rest is cut with a note to use `plan_read`. */
const MAX_SUMMARY = 6000;

function fieldsOf(view: PlanView): string {
  return view.fields
    .map((entry) => {
      if ('input' in entry) return `${entry.label} [input ${entry.input}]`;
      if ('field' in entry) return `${entry.label} [${entry.field}]`;
      const bound = entry.value.field ?? entry.value.record ?? entry.value.context;
      return `${entry.label} [${bound ?? 'value'}]`;
    })
    .join(', ');
}

function sourceOf(view: PlanView): string {
  return 'collection' in view
    ? `collection ${view.collection}`
    : `resource ${view.source.resource}`;
}

/** The outline of `plan`. */
export function planSummary(plan: FeaturePlan): string {
  const lines: string[] = [
    `Feature ${plan.feature.id} version ${plan.feature.version}${plan.feature.description ? `: ${plan.feature.description}` : ''}`,
    `Permissions: ${plan.permissions.length > 0 ? plan.permissions.join(', ') : '(none)'}`,
  ];
  const collections = Object.entries(plan.collections ?? {});
  lines.push(collections.length > 0 ? 'Collections:' : 'Collections: (none)');
  for (const [name, collection] of collections) {
    if (!collection) continue;
    const required = new Set(collection.record.required ?? []);
    const fields = Object.entries(collection.record.properties).map(([field, schema]) => {
      const type =
        schema?.type === 'string' && schema.enum ? `enum ${schema.enum.join('|')}` : schema?.type;
      return `${field} (${type}${required.has(field) ? ', required' : ''})`;
    });
    lines.push(
      `- ${name} (access ${collection.access}, anchored by ${collection.anchor.field}; indexes ${collection.indexes.join(', ') || 'none'}): ${fields.join(', ')}`,
    );
  }
  const pages = Object.entries(plan.pages);
  lines.push(pages.length > 0 ? 'Pages:' : 'Pages: (none)');
  for (const [id, page] of pages) {
    if (!page) continue;
    const facts = [
      page.navigation ? `navigation “${page.navigation.label}”` : 'not in the navigation',
      page.audience ? `audience ${page.audience.roles.join(', ')}` : 'no audience',
    ];
    lines.push(`- page ${id} “${page.title}” (slug ${page.slug}; ${facts.join('; ')})`);
    for (const [index, view] of viewsOf(page).entries()) {
      const links = (view.links ?? []).map((link) => `→ ${link.page}`).join(' ');
      lines.push(
        `  - view ${viewIdOf(page, view, index)}: ${view.kind} of ${sourceOf(view)}${view.title ? ` “${view.title}”` : ''}; fields ${fieldsOf(view)}${links ? `; links ${links}` : ''}`,
      );
    }
  }
  const text = lines.join('\n');
  return text.length > MAX_SUMMARY
    ? `${text.slice(0, MAX_SUMMARY)}\n… (cut: call plan_read for the rest)`
    : text;
}
