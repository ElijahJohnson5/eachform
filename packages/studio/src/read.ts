// Narrowing readers for relay answers. The relay already checked what it forwards against the
// request and the host's tenant; these check the members Studio reads, so a malformed answer
// becomes "unavailable" instead of a crash.

import { isRecord } from './request.ts';
import type {
  AuthoringView,
  Bootstrap,
  FeatureState,
  PreviewPackage,
  Publication,
  SavedDraft,
} from './types.ts';

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function readAuthoring(value: unknown): Bootstrap['authoring'] | undefined {
  if (value === null || value === undefined) return null;
  if (!isRecord(value)) return undefined;
  const { features, blank, places } = value;
  // An older relay says nothing about new features or places: Studio does not offer them.
  if (blank !== undefined && typeof blank !== 'boolean') return undefined;
  if (places !== undefined && !isStringList(places)) return undefined;
  const rest = { blank: blank === true, places: places ?? [] };
  if (features === null || features === undefined) return { features: null, ...rest };
  return isStringList(features) ? { features, ...rest } : undefined;
}

/**
 * The relay's capabilities answer. An older relay sends no `canDraft` or `canPublish` (drafting
 * and publishing allowed, as before) and no `authoring` (taken from the host's `authoring` prop
 * instead, `undefined` here).
 */
export function readBootstrap(value: unknown): Bootstrap | undefined {
  if (!isRecord(value)) return undefined;
  const {
    appId,
    environmentId,
    tenantId,
    actorId,
    contractDigest,
    instance,
    canDraft,
    canPublish,
  } = value;
  const authoring = readAuthoring(value['authoring']);
  if (
    typeof appId !== 'string' ||
    typeof environmentId !== 'string' ||
    typeof tenantId !== 'string' ||
    typeof actorId !== 'string' ||
    (contractDigest !== null && typeof contractDigest !== 'string') ||
    (instance !== undefined && typeof instance !== 'string') ||
    (canDraft !== undefined && typeof canDraft !== 'boolean') ||
    (canPublish !== undefined && typeof canPublish !== 'boolean') ||
    authoring === undefined
  ) {
    return undefined;
  }
  return {
    appId,
    environmentId,
    tenantId,
    actorId,
    contractDigest,
    ...(typeof instance === 'string' ? { instance } : {}),
    canDraft: canDraft !== false,
    canPublish: canPublish !== false,
    authoring,
    // Live only when the relay says so; anything else (or nothing) keeps sample data.
    preview:
      isRecord(value['preview']) && value['preview']['data'] === 'live-read-only'
        ? 'live-read-only'
        : 'synthetic',
  };
}

/** Whether the answer came from a relay that knows about `authoring` (else: the host's prop). */
export function reportsAuthoring(value: unknown): boolean {
  return isRecord(value) && 'authoring' in value;
}

function isPublication(value: unknown): value is Publication {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['state'] === 'string' &&
    typeof value['version'] === 'string'
  );
}

function isFeature(value: unknown): value is FeatureState {
  return (
    isRecord(value) &&
    typeof value['feature'] === 'string' &&
    (value['active'] === null || isRecord(value['active'])) &&
    Array.isArray(value['offers']) &&
    Array.isArray(value['requests']) &&
    value['requests'].every(isPublication) &&
    Array.isArray(value['history'])
  );
}

export function readFeatures(value: unknown): readonly FeatureState[] | undefined {
  if (!isRecord(value) || !Array.isArray(value['features'])) return undefined;
  const features: unknown[] = value['features'];
  return features.every(isFeature) ? features : undefined;
}

export function readPublication(value: unknown): Publication | undefined {
  return isPublication(value) ? value : undefined;
}

function isPreview(value: unknown): value is PreviewPackage {
  return (
    isRecord(value) &&
    isRecord(value['offer']) &&
    Array.isArray(value['pages']) &&
    isRecord(value['fixtures']) &&
    isRecord(value['review']) &&
    Array.isArray(value['changes'])
  );
}

export function readPreview(value: unknown): PreviewPackage | undefined {
  return isPreview(value) ? value : undefined;
}

function isAuthoringView(value: unknown): value is AuthoringView {
  if (!isRecord(value) || !isRecord(value['conversation']) || !Array.isArray(value['turns'])) {
    return false;
  }
  const { id, version, feature } = value['conversation'];
  return typeof id === 'string' && typeof version === 'number' && typeof feature === 'string';
}

export function readAuthoringView(value: unknown): AuthoringView | undefined {
  return isAuthoringView(value) ? value : undefined;
}

function isSavedDraft(value: unknown): value is SavedDraft {
  return (
    isRecord(value) &&
    typeof value['conversation'] === 'string' &&
    typeof value['feature'] === 'string' &&
    (value['name'] === null || typeof value['name'] === 'string') &&
    typeof value['draftVersion'] === 'number' &&
    typeof value['savedAt'] === 'string' &&
    typeof value['yours'] === 'boolean'
  );
}

/** The saved drafts waiting to be published. */
export function readSavedDrafts(value: unknown): readonly SavedDraft[] | undefined {
  if (!isRecord(value) || !Array.isArray(value['drafts'])) return undefined;
  const drafts: unknown[] = value['drafts'];
  return drafts.every(isSavedDraft) ? drafts : undefined;
}
