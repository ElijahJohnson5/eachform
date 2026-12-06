/**
 * Held-out assertions of the authoring evals: structural checks of the plan an author produced,
 * against the draft it started from. They look at shapes (a new optional field shown on a page,
 * a list filtered on a field, an audience), never at wording beyond a label containing a word.
 */

import { canonicalize } from '@eachform/protocol';
import type { FeaturePlan, FieldSchema, PlanCollection, PlanView } from '@eachform/protocol';

import {
  allViews,
  collectionOf,
  entriesOf,
  isCollectionView,
  isDisplayField,
  isEditField,
  linksOf,
  pageOf,
  recordFieldOf,
  viewCollection,
  viewOf,
  viewsOf,
} from '../ops/access.ts';
import type { LocatedView } from '../ops/access.ts';
import { isResourceView } from '../plan/binding.ts';
import { failedAfterSaveAssertion } from './assert-after-save.ts';
import { failedBoardAssertion } from './assert-board.ts';
import { failedExpressionAssertion } from './assert-expressions.ts';
import { failedMenuAssertion } from './assert-navigation.ts';
import { failedRegionAssertion } from './assert-regions.ts';
import { failedSummaryAssertion } from './assert-summary.ts';
import type { Assertion, CollectionMatch, PageMatch } from './types.ts';

/** The draft before the turn and the plan after it (both normalized). */
export interface AssertionContext {
  readonly before: FeaturePlan;
  readonly after: FeaturePlan;
}

const has = (text: string | undefined, part: string): boolean =>
  text !== undefined && text.toLowerCase().includes(part.toLowerCase());

/** The field kind (ADR-0035) if it has one, `choice` for a string with choices, else the type. */
function typeOf(schema: FieldSchema): string {
  if ((schema.type === 'string' || schema.type === 'integer') && schema.kind !== undefined) {
    return schema.kind;
  }
  return schema.type === 'string' && schema.enum !== undefined ? 'choice' : schema.type;
}

/** Whether `schema` is of `type`: a type, a kind, or `reference:<entity>`. */
function isOfType(schema: FieldSchema, type: string): boolean {
  if (typeOf(schema) === type) return true;
  return (
    schema.type === 'string' &&
    schema.kind === 'reference' &&
    type === `reference:${schema.entity ?? ''}`
  );
}

function fieldsOf(collection: PlanCollection | undefined): [string, FieldSchema][] {
  const out: [string, FieldSchema][] = [];
  for (const [name, schema] of Object.entries(collection?.record.properties ?? {})) {
    if (schema !== undefined) out.push([name, schema]);
  }
  return out;
}

/** The label each view over `collection` shows `field` with. */
function labelsOf(plan: FeaturePlan, collection: string, field: string): [LocatedView, string][] {
  const out: [LocatedView, string][] = [];
  for (const located of allViews(plan)) {
    const { view } = located;
    if (!isCollectionView(view) || view.collection !== collection) continue;
    for (const entry of view.fields) {
      if (recordFieldOf(entry) === field) out.push([located, entry.label]);
    }
  }
  return out;
}

function shows(view: PlanView, field: string): boolean {
  return entriesOf(view).some((entry) => recordFieldOf(entry) === field);
}

function choicesOf(plan: FeaturePlan, collection: string, field: string): readonly string[] {
  const schema = collectionOf(plan, collection)?.record.properties[field];
  return schema?.type === 'string' ? (schema.enum ?? []) : [];
}

function sameRoles(roles: readonly string[] | undefined, expected: readonly string[]): boolean {
  return canonicalize([...(roles ?? [])].toSorted()) === canonicalize([...expected].toSorted());
}

function pageMatches(plan: FeaturePlan, before: FeaturePlan, match: PageMatch): number {
  let count = 0;
  for (const [pageId, page] of Object.entries(plan.pages)) {
    if (page === undefined) continue;
    if (match.audience && !sameRoles(page.audience?.roles, match.audience)) continue;
    if (match.surface !== undefined && page.surface !== match.surface) continue;
    if (match.navigation !== undefined && (page.navigation !== undefined) !== match.navigation) {
      continue;
    }
    const viewMatches = viewsOf(page).some((view) => {
      if (match.viewKind && view.kind !== match.viewKind) return false;
      const collection = viewCollection(view);
      if (match.collection === 'new') {
        if (collection === undefined || collectionOf(before, collection)) return false;
      } else if (match.collection && collection !== match.collection) return false;
      if (match.resource && (!isResourceView(view) || view.source.resource !== match.resource)) {
        return false;
      }
      if (match.whereField) {
        const where = view.kind === 'list' && isCollectionView(view) ? view.where : undefined;
        const binding = where?.[match.whereField];
        if (binding === undefined) return false;
        if (
          match.whereConst !== undefined &&
          !('const' in binding && binding.const === match.whereConst)
        ) {
          return false;
        }
      }
      return true;
    });
    if (viewMatches && pageId.length > 0) count += 1;
  }
  return count;
}

function collectionMatches(
  plan: FeaturePlan,
  before: FeaturePlan,
  match: CollectionMatch,
): boolean {
  return Object.entries(plan.collections ?? {}).some(([name, collection]) => {
    if (collection === undefined || collectionOf(before, name)) return false;
    if (match.anchor && collection.anchor?.entity !== match.anchor) return false;
    const fields = fieldsOf(collection);
    if (match.fieldTypes?.some((type) => !fields.some(([, schema]) => isOfType(schema, type)))) {
      return false;
    }
    if (match.choiceValues !== undefined) {
      const enough = fields.some(
        ([, schema]) =>
          schema.type === 'string' && (schema.enum?.length ?? 0) >= (match.choiceValues ?? 0),
      );
      if (!enough) return false;
    }
    return true;
  });
}

/** View `view` of page `page`. */
function viewAt(plan: FeaturePlan, page: string, view: string): PlanView | undefined {
  const found = pageOf(plan, page);
  return found ? viewOf(found, view)?.view : undefined;
}

const fail = (condition: boolean, message: string): string | undefined =>
  condition ? undefined : message;

/** Why `assertion` does not hold, or `undefined` when it does. */
export function failedAssertion(
  assertion: Assertion,
  context: AssertionContext,
): string | undefined {
  const { before, after } = context;
  switch (assertion.kind) {
    case 'unchanged':
      return fail(canonicalize(before) === canonicalize(after), 'the plan changed');
    case 'labelIncludes': {
      const labels = labelsOf(after, assertion.collection, assertion.field).filter(
        ([located]) =>
          (assertion.page === undefined || located.pageId === assertion.page) &&
          (assertion.view === undefined || located.viewId === assertion.view),
      );
      const matching = labels.filter(([, label]) => has(label, assertion.text));
      const holds =
        labels.length > 0 &&
        (assertion.everywhere ? matching.length === labels.length : matching.length > 0);
      return fail(
        holds,
        `${assertion.field} is not labelled “${assertion.text}”: ${labels.map(([, label]) => label).join(', ')}`,
      );
    }
    case 'newFields': {
      const required = new Set(collectionOf(after, assertion.collection)?.record.required ?? []);
      const old = collectionOf(before, assertion.collection);
      const found = fieldsOf(collectionOf(after, assertion.collection)).filter(
        ([name, schema]) =>
          old?.record.properties[name] === undefined &&
          (assertion.type === undefined || isOfType(schema, assertion.type)) &&
          (assertion.required === undefined || required.has(name) === assertion.required),
      );
      return fail(
        found.length >= assertion.count,
        `${found.length} matching new fields on ${assertion.collection}`,
      );
    }
    case 'newFieldShown': {
      const old = collectionOf(before, assertion.collection);
      const added = fieldsOf(collectionOf(after, assertion.collection))
        .map(([name]) => name)
        .filter((name) => old?.record.properties[name] === undefined);
      const page = pageOf(after, assertion.page);
      const one =
        assertion.view === undefined ? undefined : viewAt(after, assertion.page, assertion.view);
      const views = page ? (assertion.view === undefined ? viewsOf(page) : one ? [one] : []) : [];
      return fail(
        views.some((view) => added.some((name) => shows(view, name))),
        `no new field of ${assertion.collection} on ${assertion.page}`,
      );
    }
    case 'fieldShown': {
      const page = pageOf(after, assertion.page);
      const one =
        assertion.view === undefined ? undefined : viewAt(after, assertion.page, assertion.view);
      const candidates = page
        ? assertion.view === undefined
          ? viewsOf(page)
          : one
            ? [one]
            : []
        : [];
      const shown = page
        ? candidates.some(
            (view) =>
              isCollectionView(view) &&
              view.collection === assertion.collection &&
              shows(view, assertion.field),
          )
        : false;
      return fail(
        shown === assertion.shown,
        `${assertion.field} ${shown ? 'is' : 'is not'} shown on ${assertion.page}`,
      );
    }
    case 'fieldDisplay': {
      const view = viewAt(after, assertion.page, assertion.view);
      const entry = (view === undefined ? [] : entriesOf(view)).find(
        (item) => recordFieldOf(item) === assertion.field,
      );
      const display = entry && isDisplayField(entry) ? (entry.display ?? 'text') : undefined;
      return fail(
        display === assertion.display,
        `${assertion.field} is shown as ${display ?? 'nothing'}`,
      );
    }
    case 'fieldExists': {
      const exists =
        collectionOf(after, assertion.collection)?.record.properties[assertion.field] !== undefined;
      return fail(
        exists === assertion.exists,
        `${assertion.field} ${exists ? 'exists' : 'does not exist'}`,
      );
    }
    case 'enumGrows': {
      const grown =
        choicesOf(after, assertion.collection, assertion.field).length -
        choicesOf(before, assertion.collection, assertion.field).length;
      return fail(grown >= assertion.by, `${assertion.field} has ${grown} more choices`);
    }
    case 'choiceLabelIncludes': {
      const values = choicesOf(after, assertion.collection, assertion.field);
      const labels = allViews(after).flatMap(({ view }) =>
        isCollectionView(view) && view.collection === assertion.collection
          ? view.fields.flatMap((entry) =>
              isEditField(entry) && entry.field === assertion.field
                ? Object.values(entry.options ?? {})
                : [],
            )
          : [],
      );
      const words = [...labels, ...values.map((value) => value.replaceAll('_', ' '))];
      return fail(
        words.some((word) => has(word, assertion.text)),
        `no choice “${assertion.text}”`,
      );
    }
    case 'audience': {
      const roles = pageOf(after, assertion.page)?.audience?.roles;
      const holds =
        assertion.roles === null ? roles === undefined : sameRoles(roles, assertion.roles);
      return fail(holds, `${assertion.page} is for ${roles?.join(', ') ?? 'everyone'}`);
    }
    case 'navigation': {
      const entry = pageOf(after, assertion.page)?.navigation;
      const holds =
        (entry !== undefined) === assertion.present &&
        (assertion.labelIncludes === undefined || has(entry?.label, assertion.labelIncludes));
      return fail(
        holds,
        `${assertion.page} navigation is ${entry ? `“${entry.label}”` : 'absent'}`,
      );
    }
    case 'pageTitleIncludes':
      return fail(
        has(pageOf(after, assertion.page)?.title, assertion.text),
        `${assertion.page} title`,
      );
    case 'pageCount': {
      const delta = Object.keys(after.pages).length - Object.keys(before.pages).length;
      return fail(delta === assertion.delta, `${delta} pages added`);
    }
    case 'collectionCount': {
      const delta =
        Object.keys(after.collections ?? {}).length - Object.keys(before.collections ?? {}).length;
      return fail(delta === assertion.delta, `${delta} collections added`);
    }
    case 'page': {
      const count = pageMatches(after, before, assertion.match);
      return fail(
        count >= (assertion.atLeast ?? 1),
        `${count} pages match ${JSON.stringify(assertion.match)}`,
      );
    }
    case 'collection':
      return fail(
        collectionMatches(after, before, assertion.match),
        `no new collection matches ${JSON.stringify(assertion.match)}`,
      );
    case 'filter': {
      const view = viewAt(after, assertion.page, assertion.view);
      const binding =
        view?.kind === 'list' && isCollectionView(view) ? view.where?.[assertion.field] : undefined;
      const holds =
        binding !== undefined &&
        (assertion.const === undefined ||
          ('const' in binding && binding.const === assertion.const));
      return fail(
        holds,
        `${assertion.page}/${assertion.view} is not filtered on ${assertion.field}`,
      );
    }
    case 'sort': {
      const view = viewAt(after, assertion.page, assertion.view);
      const sort = view?.kind === 'list' && isCollectionView(view) ? view.sort : undefined;
      const direction = sort?.direction ?? 'asc';
      return fail(
        sort?.field === assertion.field &&
          (assertion.direction === undefined || direction === assertion.direction),
        `sorted by ${sort === undefined ? 'creation time' : `${sort.field} ${direction}`}`,
      );
    }
    case 'limit': {
      const view = viewAt(after, assertion.page, assertion.view);
      const limit = view?.kind === 'list' && isCollectionView(view) ? view.limit : undefined;
      return fail(limit === assertion.limit, `limit is ${String(limit)}`);
    }
    case 'link': {
      const view = viewAt(after, assertion.page, assertion.view);
      const present = (view === undefined ? [] : linksOf(view)).some(
        (link) => link.page === assertion.to,
      );
      return fail(
        present === assertion.present,
        `link to ${assertion.to} ${present ? 'present' : 'absent'}`,
      );
    }
    case 'viewOrder': {
      const page = pageOf(after, assertion.page);
      const ids = page ? (page.views ?? []).map((view) => view.id) : [];
      const order = assertion.ids.map((id) => ids.indexOf(id));
      const holds = order.every(
        (position, index) => position >= 0 && (index === 0 || position > (order[index - 1] ?? -1)),
      );
      return fail(holds, `views are ${ids.join(', ')}`);
    }
    case 'viewLabelIncludes': {
      const view = viewAt(after, assertion.page, assertion.view);
      const words = [
        view?.title,
        view?.kind === 'action' || view?.kind === 'create' || view?.kind === 'edit'
          ? view.submitLabel
          : undefined,
      ];
      return fail(
        words.some((word) => has(word, assertion.text)),
        `${assertion.view} is not called “${assertion.text}”`,
      );
    }
    case 'firstField': {
      const at = viewAt(after, assertion.page, assertion.view);
      const first = at === undefined ? undefined : entriesOf(at)[0];
      const key = first ? recordFieldOf(first) : undefined;
      return fail(key === assertion.value, `first field is ${String(key)}`);
    }
    case 'descriptionIncludes':
      return fail(has(after.feature.description, assertion.text), 'description');
    case 'permissionsUnchanged':
      return fail(
        canonicalize([...after.permissions].toSorted()) ===
          canonicalize([...before.permissions].toSorted()),
        `permissions are ${after.permissions.join(', ')}`,
      );
    case 'summary':
    case 'summaryTile':
      return failedSummaryAssertion(assertion, before, after);
    case 'board':
      return failedBoardAssertion(assertion, before, after);
    case 'region':
      return failedRegionAssertion(assertion, after);
    case 'menu':
      return failedMenuAssertion(assertion, after);
    case 'afterSave':
      return failedAfterSaveAssertion(assertion, after);
    case 'condition':
    case 'computed':
      return failedExpressionAssertion(assertion, after);
    default:
      return unknownAssertion(assertion);
  }
}

function unknownAssertion(assertion: never): string {
  return `unknown assertion ${JSON.stringify(assertion)}`;
}
