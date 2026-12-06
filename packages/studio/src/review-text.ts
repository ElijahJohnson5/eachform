// Studio's review in the host's product language (ADR-0020): what a revision adds or changes, from
// the control plane's structured facts. Pure functions, so the wording is tested on its own.

import { humanize } from './format.ts';
import { parentText, returnsText } from './review-pages-text.ts';

export interface ReviewPage {
  readonly id: string;
  /** Its slug (older reviews may not say). */
  readonly slug?: string;
  readonly title: string;
  readonly navigation: string | null;
  readonly audience: readonly string[] | null;
}

export interface ReviewCollection {
  readonly name: string;
  readonly description: string | null;
  readonly accessClass: string | null;
  readonly anchor: string | null;
  readonly fields: readonly string[];
  readonly operations: readonly string[];
}

export interface ReviewPermission {
  readonly name: string;
  readonly description: string | null;
}

export interface Review {
  readonly version: string;
  readonly description: string | null;
  readonly pages: readonly ReviewPage[];
  readonly collections: readonly ReviewCollection[];
  readonly permissions: readonly ReviewPermission[];
  readonly hostDecides: boolean;
}

export interface ReviewChange {
  readonly kind: string;
  readonly subject: string;
  readonly before: unknown;
  readonly after: unknown;
}

/** The host's words in review text: its product name and what it calls its roles. */
export interface ReviewWords {
  /** The provider's product name, e.g. `FieldOps`. */
  readonly provider: string;
  /** Plural role names by role id (`admin` → `administrators`); others are pluralized. */
  readonly roles?: Readonly<Record<string, string>>;
}

/** Said wherever metadata cannot decide who sees what. */
export function hostDecides(words: ReviewWords): string {
  return `Final access is decided by ${words.provider} on every request.`;
}

const OPERATION_WORDS: Readonly<Record<string, string>> = {
  read: 'open',
  list: 'list',
  create: 'add',
  update: 'edit',
  transition: 'change the status of',
};

function roleWord(role: string, words: ReviewWords): string {
  return words.roles?.[role] ?? `${role.replaceAll('_', ' ')}s`;
}

/** A collection as people say it: `toolLoans` -> `tool loans`. */
function records(name: string): string {
  return humanize(name).toLowerCase();
}

function list(words: readonly string[]): string {
  if (words.length <= 1) return words.join('');
  return `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`;
}

function quoted(value: unknown): string {
  return typeof value === 'string' ? `“${value}”` : 'none';
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/** New choices of existing fields (ADR-0035): `the choice “Urgent” to “Priority”`. */
function choiceTexts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (typeof item !== 'object' || item === null) return [];
    const field: unknown = Reflect.get(item, 'field');
    const values = strings(Reflect.get(item, 'values'));
    if (typeof field !== 'string' || values.length === 0) return [];
    const noun = values.length === 1 ? 'the choice' : 'the choices';
    return [`${noun} ${list(values.map((label) => `“${label}”`))} to “${field}”`];
  });
}

function pageTitle(review: Review, id: string): string {
  return review.pages.find((page) => page.id === id)?.title ?? id;
}

/** A permission's contract description as a verb phrase ("add a note …"), if it has one. */
function permissionDoes(review: Review, name: string): string | null {
  const text = review.permissions.find((permission) => permission.name === name)?.description;
  const trimmed = text?.trim().replace(/\.$/, '');
  if (!trimmed) return null;
  return `${trimmed.charAt(0).toLowerCase()}${trimmed.slice(1)}`;
}

/** Who a page is meant for, or the host's rule when it names nobody. */
export function audienceText(audience: readonly string[] | null, words: ReviewWords): string {
  if (!audience || audience.length === 0)
    return `Anyone ${words.provider} lets open feature pages. ${hostDecides(words)}`;
  return `Meant for ${list(audience.map((role) => roleWord(role, words)))}. ${hostDecides(words)}`;
}

/** What people can do with a collection's records, from the proposed operations. */
export function operationsText(collection: ReviewCollection, words: ReviewWords): string {
  const verbs = collection.operations.map((operation) => OPERATION_WORDS[operation] ?? operation);
  const scope =
    collection.accessClass === 'job-anchored' && collection.anchor
      ? `, each record tied to a job; ${words.provider} checks the job for every person and record`
      : '';
  return verbs.length === 0
    ? `Stores ${collection.name} records; the pages do not use them${scope}.`
    : `People can ${list(verbs)} ${collection.name} records${scope}.`;
}

/** One sentence per change against the active revision. */
export function changeText(change: ReviewChange, candidate: Review, words: ReviewWords): string {
  switch (change.kind) {
    case 'version':
      return `Replaces revision ${String(change.before)} with ${String(change.after)}.`;
    case 'page_added':
      return `Adds the page ${quoted(change.after)}.`;
    case 'page_removed':
      return `Removes the page ${quoted(change.before)}.`;
    case 'page_title':
      return `Renames the page ${quoted(change.before)} to ${quoted(change.after)}.`;
    case 'navigation':
      return change.after === null
        ? `Takes ${quoted(pageTitle(candidate, change.subject))} out of the menu.`
        : change.before === null
          ? `Adds ${quoted(change.after)} to the menu.`
          : `Renames the menu entry ${quoted(change.before)} to ${quoted(change.after)}.`;
    case 'audience':
      return `Changes who ${quoted(pageTitle(candidate, change.subject))} is for: ${audienceText(strings(change.after), words)}`;
    case 'page_parent':
      return parentText(change, candidate);
    case 'page_done':
      return returnsText(change, candidate);
    case 'page_content': {
      const added = strings(change.after);
      const removed = strings(change.before);
      const parts = [
        ...(added.length > 0 ? [`shows ${list(added.map((label) => `“${label}”`))}`] : []),
        ...(removed.length > 0
          ? [`no longer shows ${list(removed.map((label) => `“${label}”`))}`]
          : []),
      ];
      return `${quoted(pageTitle(candidate, change.subject))} ${list(parts)}.`;
    }
    case 'page_rules': {
      // When fields show or are required, and what is computed (ADR-0037), in sentences.
      const added = strings(change.after);
      const removed = strings(change.before);
      const page = quoted(pageTitle(candidate, change.subject));
      if (removed.length === 0) return `On ${page}: ${added.join('; ')}.`;
      if (added.length === 0) return `On ${page}, no longer: ${removed.join('; ')}.`;
      return `On ${page}: ${added.join('; ')} (was: ${removed.join('; ')}).`;
    }
    case 'region_layout':
      // The engine says it in the tenant's words (ADR-0031): "Rearranges the job page: …".
      return typeof change.after === 'string'
        ? `${change.after}.`
        : 'Changes the layout of a page of the app.';
    case 'menu_arrangement':
      // The engine says it in the tenant's words (ADR-0041): "Arranges the main menu: …".
      return typeof change.after === 'string'
        ? `${change.after}.`
        : 'Changes the order of the app’s menu.';
    case 'page_layout':
      return `Rearranges ${quoted(pageTitle(candidate, change.subject))}: the same information, in a different order or layout.`;
    case 'collection_added':
      return `Starts storing ${records(change.subject)} records.`;
    case 'collection_removed':
      return `Stops using ${records(change.subject)} records (they are kept, not deleted).`;
    case 'collection_fields': {
      const after = typeof change.after === 'object' && change.after !== null ? change.after : {};
      const added = strings(Reflect.get(after, 'added'));
      const choices = choiceTexts(Reflect.get(after, 'choices'));
      const version = Reflect.get(after, 'version');
      const kept = `${records(change.subject)} records`;
      const fields = list(added.map((field) => `“${field}”`));
      const what =
        added.length > 0 && choices.length > 0
          ? `Adds ${fields} to ${kept}, and ${list(choices)}`
          : added.length > 0
            ? `Adds ${fields} to ${kept}`
            : choices.length > 0
              ? `Adds ${list(choices)} on ${kept}`
              : `Changes how ${kept} are stored`;
      return `${what} (layout ${String(version)}). Once records are saved this way, an older revision may not be restorable.`;
    }
    case 'operations':
      return `Changes what people can do with ${change.subject} records: ${list(strings(change.after).map((op) => OPERATION_WORDS[op] ?? op))}.`;
    case 'permission_added': {
      // What the permission lets people do, in the host's words, then its name for reference.
      const does = permissionDoes(candidate, change.subject);
      return does
        ? `Lets it ${does} (${words.provider} permission ${quoted(change.subject)}).`
        : `Asks for the ${words.provider} permission ${quoted(change.subject)}.`;
    }
    case 'permission_removed':
      return `No longer uses the ${words.provider} permission ${quoted(change.subject)}.`;
    default:
      return `Changes ${change.subject || 'the revision'}.`;
  }
}
