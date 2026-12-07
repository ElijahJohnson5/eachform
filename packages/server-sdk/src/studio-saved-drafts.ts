/**
 * The tenant's saved Studio drafts waiting to be published (D8): `GET authoring/conversations`,
 * for anyone who may draft or publish. The control plane lists every conversation of the tenant
 * whose saved draft still refines what the tenant runs; the relay checks the answer is for the
 * host's own tenant and passes each draft on member by member, so a publisher can open, check and
 * publish a draft someone else saved. Who saved it is said only as `yours` or not.
 */
import type { TrustedContext } from './context.ts';
import { isJsonObject } from './json-data.ts';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** At most the conversations a tenant keeps. */
export const MAX_SAVED_DRAFTS = 50;
const MAX_NAME = 200;

/** A saved draft waiting to be published, as Studio lists it. */
export interface SavedDraft {
  readonly conversation: string;
  readonly feature: string;
  /** The name the organization gave its own feature, or `null`. */
  readonly name: string | null;
  readonly draftVersion: number;
  readonly savedAt: string;
  /** Whether the person asking started the conversation. */
  readonly yours: boolean;
}

function readOne(value: unknown): SavedDraft | undefined {
  if (!isJsonObject(value)) return undefined;
  const { conversation, feature, name, draftVersion, savedAt, yours } = value;
  if (
    typeof conversation !== 'string' ||
    !UUID.test(conversation) ||
    typeof feature !== 'string' ||
    feature.length > 80 ||
    !SLUG.test(feature) ||
    !(name === null || (typeof name === 'string' && name !== '' && name.length <= MAX_NAME)) ||
    typeof draftVersion !== 'number' ||
    !Number.isSafeInteger(draftVersion) ||
    draftVersion < 1 ||
    typeof savedAt !== 'string' ||
    savedAt.length > 64 ||
    !TIME.test(savedAt) ||
    typeof yours !== 'boolean'
  ) {
    return undefined;
  }
  return { conversation, feature, name, draftVersion, savedAt, yours };
}

/** The checked drafts of a control-plane answer for `context`'s tenant, or `undefined`. */
export function readSavedDrafts(
  value: unknown,
  context: TrustedContext,
): { readonly drafts: SavedDraft[] } | undefined {
  if (!isJsonObject(value) || value['tenant'] !== context.tenantId) return undefined;
  const listed = value['drafts'];
  if (!Array.isArray(listed) || listed.length > MAX_SAVED_DRAFTS) return undefined;
  const drafts: SavedDraft[] = [];
  for (const item of listed) {
    const draft = readOne(item);
    if (!draft) return undefined;
    drafts.push(draft);
  }
  return { drafts };
}
