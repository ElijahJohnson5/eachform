/**
 * Studio publishing operations the host relay forwards (ADR-0020): offered revisions, their
 * preview packages, publication requests, rollbacks, renaming a feature the tenant made in
 * Studio (ADR-0033), and turning such a feature off and on (ADR-0043). Each operation has a fixed path, an exact
 * request body shape (or none) and a response cap; responses are checked against the request and
 * the host's own tenant before they reach the browser. Refusals (409) pass through with their code
 * and product-language message so Studio can say what to do.
 */
import type { TrustedContext } from './context.ts';
import { isJsonObject, type JsonObject } from './json-data.ts';
import { declaresMoreThan, readLimited } from './streams.ts';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_REQUEST_BYTES = 1024;
const MAX_MESSAGE = 2000;

/** Response caps: a preview package carries every page tree and the pinned fixtures. */
export const MAX_PREVIEW_BYTES: number = 768 * 1024;
export const MAX_FEATURES_BYTES: number = 128 * 1024;
export const MAX_PUBLICATION_BYTES: number = 16 * 1024;

export type PublishingBody = 'publication' | 'rollback' | 'name' | 'switch';
/** Turning one of the organization's own features off for its team, or on again (ADR-0043). */
const SWITCHES = new Set(['turn-off', 'turn-on']);
/** A name the browser may send; the control plane decides what a name is (1 to 80 characters). */
const MAX_NAME = 200;

export interface PublishingOperation {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly body?: PublishingBody;
  /**
   * Changes what is live (a publication request, a restore, turning a feature off or on): the
   * author must be a publisher.
   */
  readonly publishes?: boolean;
  readonly maxResponseBytes: number;
  /** Whether a 2xx response belongs to this request and the host's tenant. */
  readonly accepts: (value: JsonObject, context: TrustedContext) => boolean;
}

const isPublication = (id?: string) => (value: JsonObject) =>
  typeof value['id'] === 'string' &&
  UUID.test(value['id']) &&
  (id === undefined || value['id'] === id) &&
  typeof value['state'] === 'string' &&
  CODE.test(value['state']);

/** The publishing operation for a browser request, or `undefined` when it is not one. */
export function publishingOperation(
  method: string,
  segments: readonly string[],
): PublishingOperation | undefined {
  const [surface, id, action] = segments;
  if (method === 'GET' && segments.length === 1 && surface === 'features') {
    return {
      method,
      path: 'features',
      maxResponseBytes: MAX_FEATURES_BYTES,
      accepts: (value) => Array.isArray(value['features']),
    };
  }
  if (surface === 'offers' && segments.length === 3 && id && UUID.test(id)) {
    if (method === 'GET' && action === 'preview') {
      return {
        method,
        path: `offers/${id}/preview`,
        maxResponseBytes: MAX_PREVIEW_BYTES,
        accepts: (value, context) =>
          isJsonObject(value['offer']) &&
          value['offer']['id'] === id &&
          value['tenant'] === context.tenantId,
      };
    }
    if (method === 'POST' && action === 'publication') {
      return {
        method,
        path: `offers/${id}/publication`,
        body: 'publication',
        publishes: true,
        maxResponseBytes: MAX_PUBLICATION_BYTES,
        accepts: isPublication(),
      };
    }
  }
  if (
    method === 'GET' &&
    surface === 'publications' &&
    segments.length === 2 &&
    id &&
    UUID.test(id)
  ) {
    return {
      method,
      path: `publications/${id}`,
      maxResponseBytes: MAX_PUBLICATION_BYTES,
      accepts: isPublication(id),
    };
  }
  if (
    method === 'POST' &&
    surface === 'features' &&
    segments.length === 3 &&
    action === 'rollback' &&
    id &&
    id.length <= 80 &&
    SLUG.test(id)
  ) {
    return {
      method,
      path: `features/${id}/rollback`,
      body: 'rollback',
      publishes: true,
      maxResponseBytes: MAX_PUBLICATION_BYTES,
      accepts: isPublication(),
    };
  }
  if (
    method === 'POST' &&
    surface === 'features' &&
    segments.length === 3 &&
    action !== undefined &&
    SWITCHES.has(action) &&
    id &&
    id.length <= 80 &&
    SLUG.test(id)
  ) {
    return {
      method,
      path: `features/${id}/${action}`,
      body: 'switch',
      publishes: true,
      maxResponseBytes: MAX_PUBLICATION_BYTES,
      accepts: (value) =>
        value['feature'] === id && (value['state'] === 'enabled' || value['state'] === 'disabled'),
    };
  }
  if (
    method === 'POST' &&
    surface === 'features' &&
    segments.length === 3 &&
    action === 'name' &&
    id &&
    id.length <= 80 &&
    SLUG.test(id)
  ) {
    return {
      method,
      path: `features/${id}/name`,
      body: 'name',
      maxResponseBytes: MAX_PUBLICATION_BYTES,
      accepts: (value) => value['feature'] === id && typeof value['name'] === 'string',
    };
  }
  return undefined;
}

const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && DIGEST.test(value);
const isName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME;

const BODY_FIELDS: Record<PublishingBody, Readonly<Record<string, (value: unknown) => boolean>>> = {
  publication: { bindingDigest: isDigest },
  rollback: { targetArtifactDigest: isDigest, expectedArtifactDigest: isDigest },
  name: { name: isName },
  switch: { expectedArtifactDigest: isDigest },
};

/**
 * The exact JSON body a publishing operation takes: only the named members (digests, or a name),
 * nothing else. `undefined` for anything larger, malformed or with other members.
 */
export async function readPublishingBody(
  request: Request,
  kind: PublishingBody,
): Promise<Record<string, string> | undefined> {
  if (declaresMoreThan(request.headers.get('content-length'), MAX_REQUEST_BYTES)) return undefined;
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type)) return undefined;
  try {
    const bytes = await readLimited(request.body, MAX_REQUEST_BYTES);
    if (!bytes) return undefined;
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!isJsonObject(value)) return undefined;
    const fields = Object.entries(BODY_FIELDS[kind]);
    const keys = Object.keys(value);
    if (keys.length !== fields.length || !fields.every(([field]) => keys.includes(field))) {
      return undefined;
    }
    const body: Record<string, string> = {};
    for (const [field, valid] of fields) {
      const member = value[field];
      if (typeof member !== 'string' || !valid(member)) return undefined;
      body[field] = member;
    }
    return body;
  } catch {
    return undefined;
  }
}

export interface StudioRefusal {
  readonly code: string;
  readonly message: string;
  readonly details?: JsonObject;
}

/** A control-plane refusal (409) reduced to what Studio shows; `undefined` if malformed. */
export function readRefusal(value: JsonObject | undefined): StudioRefusal | undefined {
  if (!value) return undefined;
  const { code, message, details } = value;
  if (
    typeof code !== 'string' ||
    !CODE.test(code) ||
    typeof message !== 'string' ||
    message.length === 0 ||
    message.length > MAX_MESSAGE
  ) {
    return undefined;
  }
  return isJsonObject(details) ? { code, message, details } : { code, message };
}
