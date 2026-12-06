/**
 * A short text outline of a draft plan for the model (experience plan §8.3): what `plan_apply`
 * returns after a batch and what the tool brief starts from. It names stable IDs (page, view,
 * collection and field ids) next to titles and labels, so the model can address them in its next
 * operations without reading the whole plan. `plan_read` gives the exact JSON.
 */

import type {
  BoardView,
  FeaturePlan,
  PlanSummaryGroup,
  PlanSummaryTile,
  PlanView,
  SummaryView,
} from '@eachform/protocol';

import { isBoardView, isSummaryView, linksOf, viewIdOf, viewsOf } from './ops/access.ts';

/** Longest outline (characters); the rest is cut with a note to use `plan_read`. */
const MAX_SUMMARY = 6000;

function fieldsOf(view: PlanView): string {
  if (isSummaryView(view)) return summaryOf(view);
  const fields = view.fields
    .map((entry) => {
      if ('input' in entry) return `${entry.label} [input ${entry.input}]`;
      if ('field' in entry) return `${entry.label} [${entry.field}]`;
      if ('compute' in entry.value) return `${entry.label} [computed]`;
      const bound = entry.value.field ?? entry.value.record ?? entry.value.context;
      return `${entry.label} [${bound ?? 'value'}]`;
    })
    .join(', ');
  return isBoardView(view) ? `${fields}; ${boardOf(view)}` : fields;
}

/** What a tile or group counts: `count`, `sum amountCents money USD`. */
function measure(item: PlanSummaryTile | PlanSummaryGroup): string {
  const what = item.op === 'sum' ? `sum ${item.field ?? '?'}` : 'count';
  const money = item.format === 'money' ? ` money ${item.currency ?? '?'}` : '';
  return `${what}${money}`;
}

/** `tiles open “Open” (count where status="open" → jobs), …; groups bystatus “By status” (count by status)`. */
function summaryOf(view: SummaryView): string {
  const tiles = (view.tiles ?? []).map((tile) => {
    const where = Object.entries(tile.where ?? {})
      .map(([field, constant]) => `${field}=${JSON.stringify(constant?.const)}`)
      .join(' and ');
    const link = tile.link === undefined ? '' : ` → ${tile.link.page}`;
    return `${tile.id} “${tile.label}” (${measure(tile)}${where ? ` where ${where}` : ''}${link})`;
  });
  const groups = (view.groups ?? []).map(
    (group) =>
      `${group.id} “${group.label}” (${measure(group)} by ${group.by}${group.top === undefined ? '' : `, top ${group.top}`})`,
  );
  return `tiles ${tiles.join(', ') || '(none)'}; groups ${groups.join(', ') || '(none)'}`;
}

/** `grouped by status; moves open→in_progress, in_progress→resolved; 6 per column`. */
function boardOf(view: BoardView): string {
  const moves = (view.moves ?? []).map((move) => `${move.from.join('|')}→${move.to}`);
  return `grouped by ${view.groupBy}; moves ${moves.join(', ') || '(none: read only)'}${view.columnLimit === undefined ? '' : `; ${view.columnLimit} per column`}`;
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
      const links = linksOf(view)
        .map((link) => `→ ${link.page}`)
        .join(' ');
      const shown = isSummaryView(view) ? fieldsOf(view) : `fields ${fieldsOf(view)}`;
      lines.push(
        `  - view ${viewIdOf(page, view, index)}: ${view.kind} of ${sourceOf(view)}${view.title ? ` “${view.title}”` : ''}; ${shown}${links ? `; links ${links}` : ''}`,
      );
    }
  }
  // Regions (ADR-0031): each rearranged region's rows, a cell a block or a view.
  for (const [name, region] of Object.entries(plan.regions ?? {})) {
    if (!region) continue;
    const rows = region.layout.map((row) =>
      row.cells.map((cell) => ('block' in cell ? cell.block : `view ${cell.view}`)).join(' | '),
    );
    lines.push(`Region ${name} rearranged: ${rows.map((row) => `[${row}]`).join(' then ')}`);
    for (const view of region.views ?? []) {
      lines.push(
        `  - view ${view.id ?? '?'}: ${view.kind} of ${sourceOf(view)}${view.title ? ` “${view.title}”` : ''}`,
      );
    }
  }
  const text = lines.join('\n');
  return text.length > MAX_SUMMARY
    ? `${text.slice(0, MAX_SUMMARY)}\n… (cut: call plan_read for the rest)`
    : text;
}
