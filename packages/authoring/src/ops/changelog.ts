/**
 * Changelog lines (ADR-0029): what one applied operation changed, in product language for a tenant
 * administrator, generated deterministically from the operation and the plan before and after it.
 * Never model text, never IDs or enum codes. They feed Studio's stream and History.
 *
 * "Added field “Serial / asset tag” (required text) to Equipment",
 * "Renamed “Serial” to “Serial / asset tag”", "Hid “Notes” on Out-of-service equipment".
 */

import { canonicalize } from '@eachform/protocol';
import type { FeaturePlan, PlanView } from '@eachform/protocol';

import {
  collectionOf,
  fieldSchemaOf,
  isBoardView,
  isCollectionView,
  isSummaryView,
  linksOf,
  pageOf,
  recordFieldOf,
  viewOf,
  viewsOver,
} from './access.ts';
import { afterSaveLines } from './changelog-after-save.ts';
import { boardAddedLines, boardLines } from './changelog-board.ts';
import { expressionLines } from './changelog-expressions.ts';
import { navigationLines } from './changelog-navigation.ts';
import { isSlot, slotNeeding, slotWords } from './changelog-panels.ts';
import { regionLines } from './changelog-regions.ts';
import { summaryAddedLine, summaryLines } from './changelog-summary.ts';
import { viewFieldLines } from './changelog-views.ts';
import {
  actionName,
  bindingWords,
  choiceLabel,
  collectionName,
  fieldLabel,
  list,
  pageName,
  permissionWords,
  placeName,
  quote,
  roleWords,
  sortWords,
  stepNoun,
  typeWords,
  viewNoun,
  words,
} from './describe.ts';
import type { PlanOp } from './types.ts';

/** The view an operation addresses, in a plan. */
function viewIn(plan: FeaturePlan, page: string, view: string): PlanView | undefined {
  const found = pageOf(plan, page);
  return found === undefined ? undefined : viewOf(found, view)?.view;
}

/** The collection a record view or board is over (`''` for a resource view or a summary). */
function collectionOfView(view: PlanView | undefined): string {
  return view !== undefined && (isCollectionView(view) || isBoardView(view)) ? view.collection : '';
}

/** Lines for one operation applied to `before`, giving `after`. */
export function changeLines(
  op: PlanOp,
  before: FeaturePlan,
  after: FeaturePlan,
  contract: unknown,
  catalog?: unknown,
  result?: FeaturePlan,
): string[] {
  switch (op.op) {
    case 'setFeatureInfo': {
      const lines: string[] = [];
      if (op.description === null) lines.push('Removed the feature description');
      else if (op.description !== undefined) lines.push('Updated the feature description');
      if (op.version !== undefined) lines.push(`Marked the draft as version ${op.version}`);
      return lines;
    }
    case 'setPermissions': {
      const added = op.permissions.filter((name) => !before.permissions.includes(name));
      const removed = before.permissions.filter((name) => !op.permissions.includes(name));
      // A permission only a panel's slot needs says so: the plan itself never uses it.
      const why = (name: string): string => {
        const slot = slotNeeding(contract, result ?? after, name);
        return slot === undefined ? '' : `, needed to show a panel in ${slotWords(contract, slot)}`;
      };
      // With a reason after it, the quoted description loses its own full stop.
      const requested = (name: string): string => {
        const reason = why(name);
        const quoted = permissionWords(contract, name);
        return `Now requests the permission ${reason === '' ? quoted : quoted.replace(/\.”$/, '”')}${reason}`;
      };
      const lines = [
        ...added.map(requested),
        ...removed.map(
          (name) => `No longer requests the permission ${permissionWords(contract, name)}`,
        ),
      ];
      return lines.length > 0 ? lines : ['Kept the requested permissions as they were'];
    }
    case 'addCollection': {
      const fields = Object.keys(op.definition.record.properties).map((field) =>
        fieldLabel(after, op.collection, field),
      );
      const name = collectionName(after, op.collection);
      return [
        fields.length === 0
          ? `Added the record type ${quote(name)}`
          : `Added the record type ${quote(name)} with ${fields.length === 1 ? 'the field' : 'fields'} ${list(fields)}`,
      ];
    }
    case 'removeCollection':
      return [`Removed the record type ${quote(collectionName(before, op.collection))}`];
    case 'addField': {
      const kind = `${op.required === true ? 'required' : 'optional'} ${typeWords(op.schema)}`;
      const places = (op.showIn ?? []).map(({ page, view }) => placeName(after, page, view));
      const shown = places.length === 0 ? '' : `, shown on ${list([...new Set(places)])}`;
      return [
        `Added field ${quote(op.label)} (${kind}) to ${collectionName(after, op.collection)}${shown}`,
      ];
    }
    case 'removeField':
      return [
        `Removed field ${quote(fieldLabel(before, op.collection, op.field))} from ${collectionName(before, op.collection)}`,
      ];
    case 'setFieldLabel': {
      const old = new Set<string>();
      for (const { pageId, viewId, view } of viewsOver(before, op.collection)) {
        if (op.in !== undefined && (op.in.page !== pageId || op.in.view !== viewId)) continue;
        for (const entry of view.fields) {
          if (recordFieldOf(entry) === op.field && entry.label !== op.label) old.add(entry.label);
        }
      }
      const where = op.in === undefined ? '' : ` on ${placeName(after, op.in.page, op.in.view)}`;
      if (old.size === 0) return [`Kept the label ${quote(op.label)}${where}`];
      return [`Renamed ${list([...old].map(quote))} to ${quote(op.label)}${where}`];
    }
    case 'setFieldRequired': {
      const label = quote(fieldLabel(before, op.collection, op.field));
      const records = collectionName(before, op.collection);
      return [`Made ${label} ${op.required ? 'required' : 'optional'} on ${records}`];
    }
    case 'addEnumValue': {
      const label = op.label ?? choiceLabel(after, op.collection, op.field, op.value);
      return [
        `Added the choice ${quote(label)} to ${quote(fieldLabel(after, op.collection, op.field))} on ${collectionName(after, op.collection)}`,
      ];
    }
    case 'removeEnumValue':
      return [
        `Removed the choice ${quote(choiceLabel(before, op.collection, op.field, op.value))} from ${quote(fieldLabel(before, op.collection, op.field))} on ${collectionName(before, op.collection)}`,
      ];
    case 'setIndexes': {
      const previous = collectionOf(before, op.collection)?.indexes ?? [];
      const records = collectionName(after, op.collection);
      const label = (field: string): string => fieldLabel(after, op.collection, field);
      const added = op.indexes.filter((field) => !previous.includes(field)).map(label);
      const removed = previous.filter((field) => !op.indexes.includes(field)).map(label);
      const lines: string[] = [];
      if (added.length > 0) lines.push(`Lists of ${records} can now be filtered by ${list(added)}`);
      if (removed.length > 0) {
        lines.push(`Lists of ${records} can no longer be filtered by ${list(removed)}`);
      }
      return lines.length > 0 ? lines : [`Kept how lists of ${records} can be filtered`];
    }
    case 'addPage': {
      const page = pageOf(after, op.page);
      const navigation = page?.navigation
        ? `, in the navigation as ${quote(page.navigation.label)}`
        : '';
      const audience = page?.audience ? `, for ${roleWords(page.audience.roles)}` : '';
      if (page !== undefined && isSlot(contract, page.surface)) {
        return [
          `Added the panel ${quote(pageName(after, op.page))} to ${slotWords(contract, page.surface)}`,
        ];
      }
      return [`Added the page ${quote(pageName(after, op.page))}${navigation}${audience}`];
    }
    case 'removePage': {
      const links = countLinksTo(before, op.page);
      const also = links === 0 ? '' : links === 1 ? ' and the link to it' : ' and the links to it';
      return [`Removed the page ${quote(pageName(before, op.page))}${also}`];
    }
    case 'setPageTitle': {
      const old = pageName(before, op.page);
      return old === op.title
        ? [`Kept the page title ${quote(op.title)}`]
        : [`Renamed the page ${quote(old)} to ${quote(op.title)}`];
    }
    case 'setAudience': {
      const page = quote(pageName(after, op.page));
      return op.roles === null
        ? [`Made ${page} available to everyone the app allows`]
        : [`Made ${page} available to ${roleWords(op.roles)}`];
    }
    case 'setNavigation':
      return [navigationLine(before, op.page, op.navigation)];
    case 'addView':
      if (isBoardView(op.view)) return boardAddedLines(after, op.page, op.view);
      return isSummaryView(op.view)
        ? [summaryAddedLine(after, op.page, op.view)]
        : [`Added ${viewNoun(after, op.view)} to ${pageName(after, op.page)}`];
    case 'removeView': {
      const view = viewIn(before, op.page, op.view);
      const noun = view === undefined ? 'a section' : viewNoun(before, view);
      return [`Removed ${noun} from ${pageName(before, op.page)}`];
    }
    case 'setViewFields':
      return viewFieldLines(before, after, op);
    case 'setFieldCondition':
    case 'addComputedField':
    case 'removeComputedField':
      return expressionLines(op, before, after);
    case 'setViewFilter': {
      const place = placeName(after, op.page, op.view);
      const collection = collectionOfView(viewIn(after, op.page, op.view));
      const conditions = Object.entries(op.where ?? {}).flatMap(([field, binding]) =>
        binding === undefined
          ? []
          : [
              `${fieldLabel(after, collection, field)} is ${bindingWords(after, collection, field, binding)}`,
            ],
      );
      const limit = typeof op.limit === 'number' ? `, at most ${op.limit}` : '';
      // A new order sends the filter back as it was: only a changed filter is a change.
      const was = viewIn(before, op.page, op.view);
      const wasWhere = was !== undefined && 'where' in was ? (was.where ?? null) : null;
      const wasLimit = was !== undefined && 'limit' in was ? (was.limit ?? null) : null;
      const sameFilter = canonicalize(wasWhere) === canonicalize(op.where ?? null);
      const sameLimit = op.limit === undefined || op.limit === wasLimit;
      const lines =
        op.sort !== undefined && sameFilter && sameLimit
          ? []
          : conditions.length === 0
            ? [`${place} now lists all records${limit}`]
            : [`${place} now lists only records where ${list(conditions)}${limit}`];
      if (op.sort === null) lines.push(`${place} now lists the newest records last`);
      else if (op.sort !== undefined) {
        const definition = collectionOf(after, collection);
        const schema =
          definition === undefined ? undefined : fieldSchemaOf(definition, op.sort.field);
        const label = quote(fieldLabel(after, collection, op.sort.field));
        lines.push(
          `${place} now sorts by ${label}, ${sortWords(schema, op.sort.direction === 'desc')}`,
        );
      }
      return lines;
    }
    case 'addLink':
      return [`Added the link ${quote(op.link.label)} on ${placeName(after, op.page, op.view)}`];
    case 'removeLink': {
      const found = viewIn(before, op.page, op.view);
      const link = (found === undefined ? [] : linksOf(found)).find((item) => item.page === op.to);
      const label = link === undefined ? `to ${pageName(before, op.to)}` : quote(link.label);
      return [`Removed the link ${label} from ${placeName(before, op.page, op.view)}`];
    }
    case 'addActionStep': {
      const place = quote(placeName(after, op.page, op.view));
      const collection = collectionOfView(viewIn(after, op.page, op.view));
      if ('action' in op.step)
        return [`${place} now also runs ${quote(actionName(op.step.action))}`];
      const { field, from, to } = op.step.transition;
      const label = (value: string): string => quote(choiceLabel(after, collection, field, value));
      return [
        `${place} now also changes ${fieldLabel(after, collection, field)} from ${list(from.map(label), 'or')} to ${label(to)}`,
      ];
    }
    case 'bindStepInput': {
      const view = viewIn(before, op.page, op.view);
      const collection = collectionOfView(view);
      const step =
        view && isCollectionView(view) ? view.steps?.find((s) => s.id === op.step) : undefined;
      const noun = step === undefined ? 'a step' : stepNoun(before, collection, step);
      const place = quote(placeName(before, op.page, op.view));
      return op.binding === null
        ? [
            `${noun[0]?.toUpperCase() ?? ''}${noun.slice(1)} of ${place} no longer sends ${words(op.input)}`,
          ]
        : [`Changed what ${noun} of ${place} sends as ${words(op.input)}`];
    }
    case 'removeActionStep': {
      const view = viewIn(before, op.page, op.view);
      const collection = collectionOfView(view);
      const step =
        view && isCollectionView(view) ? view.steps?.find((s) => s.id === op.step) : undefined;
      const noun = step === undefined ? 'a step' : stepNoun(before, collection, step);
      return [`Removed ${noun} from ${quote(placeName(before, op.page, op.view))}`];
    }
    case 'setSummaryTiles':
    case 'setSummaryGroups':
      return summaryLines(before, after, op);
    case 'setBoard':
      return boardLines(before, after, op);
    case 'setAfterSave':
      return afterSaveLines(after, op);
    case 'replaceRegion':
      return regionLines(op, before, catalog, contract);
    case 'arrangeMenu':
      return navigationLines(op, before, catalog);
    case 'replacePlan':
      return [replaceLine(before, after)];
    default:
      return [];
  }
}

function countLinksTo(plan: FeaturePlan, page: string): number {
  let count = 0;
  for (const other of Object.values(plan.pages)) {
    for (const view of other?.views ?? []) {
      count += linksOf(view).filter((link) => link.page === page).length;
    }
  }
  return count;
}

function navigationLine(
  before: FeaturePlan,
  pageId: string,
  next: { readonly label: string; readonly order: number } | null,
): string {
  const page = quote(pageName(before, pageId));
  const previous = pageOf(before, pageId)?.navigation;
  if (next === null) {
    return previous === undefined
      ? `Kept ${page} out of the navigation`
      : `Removed ${page} from the navigation`;
  }
  if (previous === undefined) return `Added ${page} to the navigation as ${quote(next.label)}`;
  if (previous.label !== next.label) {
    return `Renamed the navigation link ${quote(previous.label)} to ${quote(next.label)}`;
  }
  return previous.order === next.order
    ? `Kept ${page} in the navigation as it was`
    : `Moved ${quote(next.label)} in the navigation`;
}

function replaceLine(before: FeaturePlan, after: FeaturePlan): string {
  if (canonicalize(before) === canonicalize(after)) return 'Kept the draft as it was';
  const pages = Object.keys(after.pages).length;
  const collections = Object.keys(after.collections ?? {}).length;
  const parts = [`${pages} ${pages === 1 ? 'page' : 'pages'}`];
  if (collections > 0)
    parts.push(`${collections} ${collections === 1 ? 'record type' : 'record types'}`);
  return `Rewrote the whole draft: ${list(parts)}`;
}
