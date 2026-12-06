/**
 * The Console's words for what tenants change: names people recognize instead of slugs, the
 * status words Studio uses (plan §7.3), and review facts (src/actions/studio_review.rs) as
 * sentences. Digests and generations never appear here; they live under Technical details.
 */
import type { Tone } from '@/components/common.tsx';
import type {
  ChangeSummary,
  InstallState,
  ReviewChange,
  StudioState,
  TenantRef,
} from '@/types/index.ts';

const STUDIO_PREFIX = 'studio-tenant-';

/**
 * `equipment-management` → `Equipment management`. A feature a tenant made in Studio shows the
 * name its tenant gave it (ADR-0033); without one, it says whose it is.
 */
export function featureName(slug: string, name?: string | null): string {
  if (name) return name;
  if (slug.startsWith(STUDIO_PREFIX)) return 'A tenant’s own feature';
  return humanize(slug);
}

/** `Made by Northwind Plumbing`: the tenant that made a feature in Studio. */
export function madeBy(tenant: TenantRef): string {
  return `Made by ${tenantName(tenant)}`;
}

export function humanize(identifier: string): string {
  const words = identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_.\s]+/)
    .filter((word) => word !== '')
    .map((word) => word.toLowerCase());
  const sentence = words.join(' ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

export function tenantName(tenant: TenantRef): string {
  return tenant.name ?? tenant.externalId;
}

export interface StatusWord {
  readonly label: string;
  readonly tone: Tone;
}

/** A publication request's state, in the words Studio shows the tenant. */
export const STUDIO_STATES: Record<StudioState, StatusWord> = {
  awaiting_approval: { label: 'Waiting for review', tone: 'warn' },
  deploying: { label: 'Deploying', tone: 'busy' },
  blocked: { label: 'Blocked', tone: 'bad' },
  active: { label: 'Live', tone: 'ok' },
  replaced: { label: 'Replaced', tone: 'idle' },
  refused: { label: 'Refused', tone: 'bad' },
  stale: { label: 'Out of date', tone: 'idle' },
  failed: { label: 'Failed', tone: 'bad' },
};

/** A tenant's installation of a feature. */
export const INSTALL_STATES: Record<InstallState, StatusWord> = {
  live: { label: 'Live', tone: 'ok' },
  deploying: { label: 'Deploying', tone: 'busy' },
  blocked: { label: 'Blocked', tone: 'bad' },
  turned_off: { label: 'Turned off', tone: 'idle' },
  not_installed: { label: 'Not installed', tone: 'idle' },
};

const OPERATIONS: Record<string, string> = {
  read: 'open',
  list: 'list',
  create: 'add',
  update: 'edit',
  transition: 'move along',
};

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function property(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return Object.entries(value).find(([name]) => name === key)?.[1];
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

const PERMISSION_VERBS: Record<string, string> = {
  read: 'read',
  list: 'list',
  write: 'change',
  create: 'add',
  update: 'edit',
  delete: 'delete',
  manage: 'manage',
  show: 'show',
  approve: 'approve',
  transition: 'move along',
};

/**
 * What a permission lets a feature do, from its id: `jobs.read` → `read jobs`,
 * `inspections.write` → `change inspections`. The host's description says more; the id itself
 * belongs under Technical details.
 */
export function permissionPhrase(id: string): string {
  const parts = id.split('.').filter((part) => part !== '');
  const action = parts.length > 1 ? parts.at(-1) : undefined;
  const subject = (action === undefined ? parts : parts.slice(0, -1))
    .map((part) => humanize(part).toLowerCase())
    .join(' ');
  if (action === undefined) return `use ${subject}`;
  return `${PERMISSION_VERBS[action] ?? humanize(action).toLowerCase()} ${subject}`;
}

/** `Can read jobs and change inspections.`, or that it reads nothing of the app. */
export function grantsSentence(grants: readonly string[]): string {
  return grants.length === 0
    ? 'Reads nothing from your app.'
    : `Can ${list(grants.map(permissionPhrase))}.`;
}

/** A host description without its closing full stop, to quote it inside a sentence. */
function quotable(description: string): string {
  return description.trim().replace(/[.!]$/, '');
}

/** "a", "a and b", "a, b and c". */
export function list(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}

function quoted(items: readonly string[]): string {
  return list(items.map((item) => `“${item}”`));
}

/** New choices of choice fields (ADR-0035): "adds the choice “Urgent” to “Priority”". */
function choiceParts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const field = text(property(entry, 'field'));
    const values = strings(property(entry, 'values'));
    if (field === null || values.length === 0) return [];
    return [
      `adds ${values.length === 1 ? 'the choice' : 'the choices'} ${quoted(values)} to “${field}”`,
    ];
  });
}

function audience(value: unknown): string {
  const roles = strings(value);
  return roles.length === 0
    ? 'everyone the app lets in'
    : list(roles.map((role) => humanize(role).toLowerCase()));
}

/** One sentence per change, or `null` for a change the list doesn't show on its own (version). */
export function describeChange(
  change: ReviewChange,
  pageTitles: Record<string, string>,
  permissions: Record<string, string> = {},
): string | null {
  const page = `“${pageTitles[change.subject] ?? humanize(change.subject)}”`;
  const records = humanize(change.subject).toLowerCase();
  switch (change.kind) {
    case 'version':
      return null;
    case 'page_added':
      return `Adds the page “${text(change.after) ?? humanize(change.subject)}”`;
    case 'page_removed':
      return `Removes the page “${text(change.before) ?? humanize(change.subject)}”`;
    case 'page_title':
      return `Renames the page “${text(change.before) ?? ''}” to “${text(change.after) ?? ''}”`;
    case 'navigation': {
      const before = text(change.before);
      const after = text(change.after);
      if (after === null) return `Takes ${page} out of the navigation`;
      if (before === null) return `Adds ${page} to the navigation as “${after}”`;
      return `Renames the navigation entry “${before}” to “${after}”`;
    }
    case 'audience':
      return `Shows ${page} to ${audience(change.after)} (was ${audience(change.before)})`;
    case 'page_parent': {
      // Child pages (ADR-0039): the page's address and breadcrumbs start under its parent.
      const parent = text(change.after) ?? text(change.before) ?? '';
      const under = `“${pageTitles[parent] ?? humanize(parent)}”`;
      return change.after === null
        ? `Takes ${page} out from under ${under}`
        : `Puts ${page} under ${under}`;
    }
    case 'page_done': {
      // Return after save (ADR-0039): where the page's forms go after saving.
      const [first] = Array.isArray(change.after) ? change.after : [];
      if (typeof first !== 'object' || first === null)
        return `${page} stays on its form after saving`;
      const target = text(Reflect.get(first, 'page'));
      const message = text(Reflect.get(first, 'message'));
      return `After saving, ${page} returns to “${humanize(target ?? '')}”${message === null ? '' : ` and says “${message}”`}`;
    }
    case 'page_content': {
      const added = strings(change.after);
      const removed = strings(change.before);
      const parts = [
        added.length > 0 ? `adds ${quoted(added)}` : null,
        removed.length > 0 ? `removes ${quoted(removed)}` : null,
      ].filter((part): part is string => part !== null);
      return `Changes what ${page} shows: ${parts.join('; ')}`;
    }
    case 'collection_added':
      return `Keeps a new kind of record: ${records}`;
    case 'collection_removed':
      return `No longer uses the ${records} records`;
    case 'collection_fields': {
      const added = strings(property(change.after, 'added'));
      const removed = strings(property(change.before, 'removed'));
      const parts = [
        added.length > 0
          ? `adds ${list(added.map((field) => humanize(field).toLowerCase()))}`
          : null,
        removed.length > 0
          ? `drops ${list(removed.map((field) => humanize(field).toLowerCase()))}`
          : null,
        ...choiceParts(property(change.after, 'choices')),
      ].filter((part): part is string => part !== null);
      return parts.length === 0
        ? `Changes how ${records} records are stored`
        : `Changes the ${records} records: ${parts.join('; ')}`;
    }
    case 'operations': {
      const after = strings(change.after).map((operation) => OPERATIONS[operation] ?? operation);
      return after.length === 0
        ? `People can no longer change ${records} records`
        : `Lets people ${list(after)} ${records} records`;
    }
    case 'permission_added': {
      const described = permissions[change.subject];
      return described === undefined
        ? `Asks to ${permissionPhrase(change.subject)}`
        : `Asks to ${permissionPhrase(change.subject)}, which your app describes as “${quotable(described)}”`;
    }
    case 'permission_removed':
      return `No longer needs to ${permissionPhrase(change.subject)}`;
    default:
      return `Changes ${humanize(change.kind).toLowerCase()} of ${humanize(change.subject).toLowerCase()}`;
  }
}

/** Each change as a sentence, with its kind (added, removed or changed) for the list's gutter. */
export function describeChanges(
  summary: ChangeSummary,
): { key: string; sentence: string; sign: 'add' | 'remove' | 'change' }[] {
  return summary.changes.flatMap((change, index) => {
    const sentence = describeChange(change, summary.pageTitles, summary.permissions);
    if (sentence === null) return [];
    const sign = change.kind.endsWith('_added')
      ? 'add'
      : change.kind.endsWith('_removed')
        ? 'remove'
        : 'change';
    return [{ key: `${change.kind}:${change.subject}:${index}`, sentence, sign }];
  });
}

/** The change in one sentence, for lists: the first change and how many more. */
export function summarize(summary: ChangeSummary | null): string {
  if (summary === null) return 'Open the request to see what it changes.';
  const sentences = describeChanges(summary).map((change) => change.sentence);
  if (sentences.length === 0) {
    return summary.firstPublish
      ? 'Turns the feature on for this tenant.'
      : 'Nothing people see changes: the same pages and records as the installed revision.';
  }
  const [first] = sentences;
  const more = sentences.length - 1;
  return more === 0
    ? `${first}.`
    : `${first}, and ${more} more ${more === 1 ? 'change' : 'changes'}.`;
}

/** What made an approval stale (binding members), as phrases for "This request changed: …". */
const STALE_MEMBERS: Record<string, string> = {
  base: 'the tenant’s installed revision changed',
  build: 'a newer build of this revision was offered',
  offer: 'the offer it was made from is gone',
  contract: 'your app’s active contract changed',
  storage: 'records the tenant already saved could not be kept safely',
  grants: 'the access it asks for changed',
  draft: 'the tenant kept editing the draft in Studio',
  policy: 'Studio access for this tenant changed',
  fixtures: 'the preview data changed',
  catalog: 'the capability catalog changed',
  checks: 'a publication check fails now',
  artifact: 'the revision itself changed',
  manifest: 'the revision itself changed',
  source: 'the revision itself changed',
  report: 'the build report changed',
};

/** The members an out-of-date request's recorded reason names ("Changed since the request: base."). */
export function staleMembers(reason: string | null): string[] {
  const match = /^Changed since the request: (.+)\.$/.exec(reason ?? '');
  return match?.[1] === undefined ? [] : match[1].split(/,\s*/);
}

/** "the tenant’s installed revision changed" → "The tenant’s installed revision changed". */
export function capitalize(phrase: string): string {
  return phrase.charAt(0).toUpperCase() + phrase.slice(1);
}

export function staleReasons(members: readonly string[]): string[] {
  return [
    ...new Set(
      members.map((member) => STALE_MEMBERS[member] ?? `${humanize(member).toLowerCase()} changed`),
    ),
  ];
}
