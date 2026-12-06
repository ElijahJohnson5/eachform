/**
 * What a draft changes, as structured facts (ADR-0023): the same shapes as the control plane's
 * review of a built revision (ADR-0020: pages, collections, permissions and changes with stable
 * kinds), computed from the draft and base plans, plus what the draft touches in the host
 * (resources it reads, actions it runs). The host turns these into product language with the same
 * text helpers as the publication review. Who may use something is the plan's declared audience;
 * the host still decides every request (`hostDecides`).
 */

import { canonicalize } from '@eachform/protocol';
import type { FeaturePlan, PlanView } from '@eachform/protocol';

import { navigationChange } from './ops/changelog-navigation.ts';
import { regionChange } from './ops/changelog-regions.ts';
import { viewRuleSentences } from './ops/describe-expressions.ts';
import { choiceLabel, fieldLabel } from './ops/describe.ts';
import {
  isCollectionView,
  isResourceView,
  isBoardView,
  isSummaryView,
  pageViews,
  viewOperations,
} from './plan/binding.ts';

export interface DraftReviewPage {
  readonly id: string;
  readonly title: string;
  readonly navigation: string | null;
  readonly audience: readonly string[] | null;
}

export interface DraftReviewCollection {
  readonly name: string;
  readonly description: string | null;
  readonly accessClass: string | null;
  readonly anchor: string | null;
  readonly fields: readonly string[];
  readonly operations: readonly string[];
}

export interface DraftReview {
  readonly version: string;
  readonly description: string | null;
  readonly pages: readonly DraftReviewPage[];
  readonly collections: readonly DraftReviewCollection[];
  readonly permissions: readonly { readonly name: string; readonly description: string | null }[];
  readonly hostDecides: true;
  /** Host resources the pages read and host actions their forms run. */
  readonly uses: { readonly resources: readonly string[]; readonly actions: readonly string[] };
}

export interface DraftChange {
  readonly kind: string;
  readonly subject: string;
  readonly before: unknown;
  readonly after: unknown;
}

type Plan = Pick<
  FeaturePlan,
  'feature' | 'pages' | 'collections' | 'permissions' | 'regions' | 'navigation'
>;

const sorted = (values: Iterable<string>): string[] => [...new Set(values)].toSorted();

function stepActions(view: PlanView): string[] {
  if (!isCollectionView(view)) return [];
  return (view.steps ?? []).flatMap((step) =>
    'action' in step && typeof step.action === 'string' ? [step.action] : [],
  );
}

function hasTransition(view: PlanView): boolean {
  return (
    isCollectionView(view) && (view.steps ?? []).some((step) => Object.hasOwn(step, 'transition'))
  );
}

/** Labels a page shows (section titles, field and form labels, link labels), for content changes. */
function labels(page: NonNullable<FeaturePlan['pages'][string]>): string[] {
  const out: string[] = [];
  for (const { view } of pageViews(page, '')) {
    if (view.title) out.push(view.title);
    if (isSummaryView(view)) {
      for (const tile of view.tiles ?? []) {
        out.push(tile.label);
        if (tile.link) out.push(tile.link.label);
      }
      for (const group of view.groups ?? []) out.push(group.label);
      continue;
    }
    if (isBoardView(view)) {
      for (const label of Object.values(view.options ?? {})) if (label) out.push(label);
    }
    for (const field of view.fields) if (field.label) out.push(field.label);
    for (const link of view.links ?? []) out.push(link.label);
  }
  return sorted(out);
}

/** A plan's pages and collections as the label helpers read them. */
const asPlan = (given: Plan): FeaturePlan => ({
  planVersion: 1,
  pins: { catalog: '', contract: '' },
  ...given,
});

/**
 * The computed values and conditions of page `id` as sentences (ADR-0037): "“Reason” shows only
 * when Status is Rejected", "“Total” is Quantity × Unit price".
 */
function rules(given: Plan, id: string): string[] {
  const plan = asPlan(given);
  const page = plan.pages[id];
  if (page === undefined) return [];
  return pageViews(page, '').flatMap(({ view }) => viewRuleSentences({ plan, view }));
}

/** The review facts of a plan. */
export function reviewOf(plan: Plan, permissionText: (name: string) => string | null): DraftReview {
  const operations = new Map<string, Set<string>>();
  const resources: string[] = [];
  const actions: string[] = [];
  const pages: DraftReviewPage[] = [];
  for (const [id, page] of Object.entries(plan.pages).toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (page === undefined) continue;
    pages.push({
      id,
      title: page.title,
      navigation: page.navigation?.label ?? null,
      audience: page.audience?.roles ?? null,
    });
    for (const { view } of pageViews(page, '')) {
      if (isResourceView(view)) resources.push(view.source.resource);
      if (isSummaryView(view) || isBoardView(view)) {
        // A summary or a board reads what a list of the same records may (ADR-0036, ADR-0038);
        // a board's moves also transition records.
        const set = operations.get(view.collection) ?? new Set<string>();
        for (const operation of viewOperations(view.kind)) set.add(operation);
        if (isBoardView(view) && (view.moves ?? []).length > 0) set.add('transition');
        operations.set(view.collection, set);
      }
      if (isCollectionView(view)) {
        const set = operations.get(view.collection) ?? new Set<string>();
        for (const operation of viewOperations(view.kind)) set.add(operation);
        if (hasTransition(view)) set.add('transition');
        operations.set(view.collection, set);
      }
      actions.push(...stepActions(view));
    }
  }
  const collections = Object.entries(plan.collections ?? {})
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([name, collection]) =>
      collection === undefined
        ? []
        : [
            {
              name,
              description: collection.description ?? null,
              accessClass: collection.access,
              anchor: collection.anchor.entity,
              fields: Object.keys(collection.record.properties ?? {}).toSorted(),
              operations: sorted(operations.get(name) ?? []),
            },
          ],
    );
  return {
    version: plan.feature.version,
    description: plan.feature.description ?? null,
    pages,
    collections,
    permissions: sorted(plan.permissions).map((name) => ({
      name,
      description: permissionText(name),
    })),
    hostDecides: true,
    uses: { resources: sorted(resources), actions: sorted(actions) },
  };
}

// Key order is not meaning: a draft read back from storage (Postgres jsonb) has its keys reordered.
const same = (a: unknown, b: unknown): boolean => canonicalize(a) === canonicalize(b);

/** What `draft` changes against `base`, in a stable order. */
export function changesOf(base: Plan, draft: Plan, catalog?: unknown): DraftChange[] {
  const changes: DraftChange[] = [];
  const add = (kind: string, subject: string, before: unknown, after: unknown): void => {
    changes.push({ kind, subject, before, after });
  };
  if (base.feature.version !== draft.feature.version) {
    add('version', '', base.feature.version, draft.feature.version);
  }
  const pageIds = sorted([...Object.keys(base.pages), ...Object.keys(draft.pages)]);
  for (const id of pageIds) {
    const before = base.pages[id];
    const after = draft.pages[id];
    if (!before && after) add('page_added', id, null, after.title);
    else if (before && !after) add('page_removed', id, before.title, null);
    if (!before || !after) continue;
    if (before.title !== after.title) add('page_title', id, before.title, after.title);
    const navBefore = before.navigation?.label ?? null;
    const navAfter = after.navigation?.label ?? null;
    if (navBefore !== navAfter) add('navigation', id, navBefore, navAfter);
    if (!same(before.audience?.roles ?? null, after.audience?.roles ?? null)) {
      add('audience', id, before.audience?.roles ?? null, after.audience?.roles ?? null);
    }
    const rulesBefore = rules(base, id);
    const rulesAfter = rules(draft, id);
    const ruled = rulesAfter.filter((rule) => !rulesBefore.includes(rule));
    const unruled = rulesBefore.filter((rule) => !rulesAfter.includes(rule));
    // What shows or is required when, and what is computed (ADR-0037), in sentences.
    if (ruled.length > 0 || unruled.length > 0) add('page_rules', id, unruled, ruled);
    const labelsBefore = labels(before);
    const labelsAfter = labels(after);
    const added = labelsAfter.filter((label) => !labelsBefore.includes(label));
    const removed = labelsBefore.filter((label) => !labelsAfter.includes(label));
    if (added.length > 0 || removed.length > 0) add('page_content', id, removed, added);
    else if (!same(before, after) && ruled.length === 0 && unruled.length === 0) {
      add('page_layout', id, null, null);
    }
  }
  const collectionNames = sorted([
    ...Object.keys(base.collections ?? {}),
    ...Object.keys(draft.collections ?? {}),
  ]);
  for (const name of collectionNames) {
    const before = base.collections?.[name];
    const after = draft.collections?.[name];
    if (!before && after) add('collection_added', name, null, name);
    else if (before && !after) add('collection_removed', name, name, null);
    else if (before && after && !same(before.record, after.record)) {
      const fieldsBefore = Object.keys(before.record.properties ?? {});
      const addedFields = Object.keys(after.record.properties ?? {}).filter(
        (field) => !fieldsBefore.includes(field),
      );
      const choices = addedChoices(base, draft, name);
      add('collection_fields', name, null, {
        added: addedFields,
        version: draft.feature.version,
        ...(choices.length === 0 ? {} : { choices }),
      });
    }
  }
  for (const name of sorted(draft.permissions)) {
    if (!base.permissions.includes(name)) add('permission_added', name, null, name);
  }
  for (const name of sorted(base.permissions)) {
    if (!draft.permissions.includes(name)) add('permission_removed', name, name, null);
  }
  // A region's layout (ADR-0031): the sentence its changelog line says, in the present tense.
  const regions = sorted([...Object.keys(base.regions ?? {}), ...Object.keys(draft.regions ?? {})]);
  for (const region of regions) {
    const before = base.regions?.[region] ?? null;
    const after = draft.regions?.[region] ?? null;
    if (same(before, after)) continue;
    add(
      'region_layout',
      region,
      before === null ? null : 'custom',
      regionChange(region, after, asPlan(base), catalog),
    );
  }
  // A menu's arrangement (ADR-0041): the sentence its changelog line says, in the present tense.
  const menus = sorted([
    ...Object.keys(base.navigation ?? {}),
    ...Object.keys(draft.navigation ?? {}),
  ]);
  for (const menu of menus) {
    const before = base.navigation?.[menu] ?? null;
    const after = draft.navigation?.[menu] ?? null;
    if (same(before, after)) continue;
    add(
      'menu_arrangement',
      menu,
      before === null ? null : 'custom',
      navigationChange(menu, after, asPlan(base), catalog),
    );
  }
  return changes;
}

/**
 * Choices a draft adds to choice fields of collection `name` the base already has (ADR-0035:
 * additive), as the draft labels them: `[{ field: "Status", values: ["Awaiting parts"] }]`.
 */
function addedChoices(
  base: Plan,
  given: Plan,
  name: string,
): { readonly field: string; readonly values: readonly string[] }[] {
  // The label helpers read only pages and collections.
  const draft = asPlan(given);
  const before = base.collections?.[name]?.record.properties ?? {};
  const after = draft.collections?.[name]?.record.properties ?? {};
  return Object.entries(after).flatMap(([field, schema]) => {
    const old = Object.hasOwn(before, field) ? before[field] : undefined;
    if (schema?.type !== 'string' || old?.type !== 'string' || !schema.enum || !old.enum) {
      return [];
    }
    const previous = old.enum;
    const values = schema.enum.filter((value) => !previous.includes(value));
    return values.length === 0
      ? []
      : [
          {
            field: fieldLabel(draft, name, field),
            values: values.map((value) => choiceLabel(draft, name, field, value)),
          },
        ];
  });
}
