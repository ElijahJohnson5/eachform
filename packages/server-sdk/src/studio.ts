import { randomBytes } from 'node:crypto';
import { Agent } from 'node:https';

import { CSRF_HEADER, CSRF_HEADER_VALUE, STUDIO_INSTANCE_HEADER } from './browser-headers.ts';
import type { TrustedContext } from './context.ts';
import { httpsRequest } from './https-request.ts';
import { isJsonObject, type JsonObject } from './json-data.ts';
import { declaresMoreThan, readLimited } from './streams.ts';
import { resolvedAuthor, studioInstanceFor } from './studio-author.ts';
import type { StudioAuthor } from './studio-author.ts';
import { handleAuthoring } from './studio-authoring-relay.ts';
import { authoringOperation } from './studio-authoring.ts';
import type { StudioAuthoring } from './studio-authoring.ts';
import type { StudioPreviewSource } from './studio-preview.ts';
import {
  publishingOperation,
  readPublishingBody,
  readRefusal,
  type PublishingOperation,
} from './studio-publishing.ts';
import type { StudioNeed, StudioSession } from './studio-session.ts';
import { createTurnStreams } from './studio-turn-stream.ts';
import { secureTlsOptions, type SecureTlsInput } from './tls.ts';

export { STUDIO_INSTANCE_HEADER } from './browser-headers.ts';
export { studioInstanceFor } from './studio-author.ts';
export type { StudioAuthor } from './studio-author.ts';
export type { StudioRefusal } from './studio-publishing.ts';
export type { SavedDraft } from './studio-saved-drafts.ts';
export type {
  StudioPreviewPage,
  StudioPreviewRefusal,
  StudioPreviewRequest,
  StudioPreviewResult,
  StudioPreviewSource,
} from './studio-preview.ts';
export type {
  AuthoringConversation,
  AuthoringDraftRecord,
  AuthoringEdit,
  AuthoringHistoryEntry,
  AuthoringResponse,
  AuthoringSave,
  AuthoringStreamEvent,
  AuthoringTurnFacts,
  AuthoringTurnRecord,
  ConversationState,
  StudioAuthoring,
} from './studio-authoring.ts';
export { BLANK_BASE, MAX_AUTHOR_MESSAGE } from './studio-authoring.ts';
export type {
  AuthoringBase,
  AuthoringInstalled,
  BaseOrigin,
  InstallCause,
} from './studio-authoring-base.ts';
export type {
  AuthoringCandidateBuild,
  AuthoringCandidateRecord,
  AuthoringCandidateResponse,
  CandidateState,
} from './studio-candidates.ts';

const UPSTREAM_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._~:@+=/-]{0,127}$/;
const BEARER = /^[A-Za-z0-9._~-]{1,512}$/;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface StudioCapabilities {
  readonly appId: string;
  readonly environmentId: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly contractDigest: string | null;
}

/**
 * What the relay's `capabilities` operation answers: the control plane's capabilities, plus what
 * only the host knows. `instance` binds the browser to this tenant and actor (send it back in
 * `STUDIO_INSTANCE_HEADER`); `canDraft` says whether this person may draft changes (Studio hides
 * drafting without it; the relay refuses every drafting request, but someone who may publish still
 * opens saved drafts read-only); `canPublish` sets the Publish button (the relay re-checks it on
 * every build of a saved draft, publish and restore); `authoring` says whether conversational drafts are on and for which
 * features (`null` features: any installed feature, the engine refuses one it cannot refine), and
 * whether the engine also starts new features from blank (ADR-0033).
 */
export interface StudioBootstrap extends StudioCapabilities {
  readonly instance: string;
  readonly canDraft: boolean;
  readonly canPublish: boolean;
  readonly authoring: {
    readonly features: readonly string[] | null;
    readonly blank: boolean;
    /** Host slots "Add something here" can draft a panel in (the engine's `places`). */
    readonly places: readonly string[];
  } | null;
  /**
   * How Studio previews drafts (E4, ADR-0030): `live-read-only` when the environment's publish
   * policy says so (`preview.data`), this relay has the host's preview source and authoring is
   * on; otherwise `synthetic` (sample data). The relay re-checks the policy on every preview.
   */
  readonly preview: { readonly data: 'live-read-only' | 'synthetic' };
}

export interface StudioDraft {
  readonly featureId: string;
  readonly draftId: string;
  readonly slug: string;
  readonly revision: number;
  readonly sourceDigest: string;
}

export interface StudioOptions {
  readonly allowedOrigin: string;
  readonly controlPlane: {
    readonly url: string;
    readonly brokerToken: string;
    readonly tls?: SecureTlsInput;
  };
  /**
   * Resolve a currently authorized administrator from the host's verified browser session: their
   * trusted context, or `{ context, canDraft, canPublish }` to say whether they may also draft
   * changes, and publish and restore (default: yes to both). `null` refuses Studio.
   */
  readonly resolveAuthor: (request: Request) => Promise<TrustedContext | StudioAuthor | null>;
  /**
   * Conversational draft authoring (ADR-0023): the host's engine. Without it the authoring
   * operations are not found.
   */
  readonly authoring?: StudioAuthoring;
  /**
   * The features the engine can refine (its plans' feature ids), so Studio offers only those.
   * Without it Studio offers every installed feature and shows the engine's refusal for others.
   */
  readonly authoringFeatures?: readonly string[];
  /**
   * Whether the engine starts new features from blank (ADR-0033: `{ start: "blank" }`), so Studio
   * offers "Something new". Default: no.
   */
  readonly authoringBlank?: boolean;
  /**
   * Live read-only previews of drafts (E4, ADR-0030): the host's preview source, normally
   * `eachform.studioPreview`. Without it Studio previews with sample data only.
   */
  readonly preview?: StudioPreviewSource;
}

export interface StudioHandlers {
  /** Pass framework-resolved segments relative to the Studio route. */
  readonly handle: (request: Request, segments: readonly string[]) => Promise<Response>;
}

function studioResponse(status: number, body: unknown): Response {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });
}

type Operation = {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly publishing?: PublishingOperation;
  /** A draft: creating one is drafting, reading one needs a drafter or a publisher. */
  readonly need?: 'drafter' | 'reader';
};

function operation(method: string, segments: readonly string[]): Operation | undefined {
  const [surface, id] = segments;
  if (method === 'GET' && segments.length === 1 && surface === 'capabilities') {
    return { method, path: 'capabilities' };
  }
  if (method === 'POST' && segments.length === 1 && surface === 'drafts') {
    return { method, path: 'drafts', need: 'drafter' };
  }
  if (method === 'GET' && segments.length === 2 && surface === 'drafts' && id && UUID.test(id)) {
    return { method, path: `drafts/${id}`, need: 'reader' };
  }
  const publishing = publishingOperation(method, segments);
  return publishing && { method: publishing.method, path: publishing.path, publishing };
}

function allowedRequest(request: Request, origin: string): boolean {
  const site = request.headers.get('sec-fetch-site');
  const supplied = request.headers.get('origin');
  return (
    request.headers.get(CSRF_HEADER) === CSRF_HEADER_VALUE &&
    !request.headers.has('authorization') &&
    (site === null || site === 'same-origin') &&
    (supplied === origin || (supplied === null && request.method === 'GET'))
  );
}

/** Frameworks such as Next.js pass a (possibly empty) body stream on every POST. */
async function isEmptyBody(request: Request): Promise<boolean> {
  if (declaresMoreThan(request.headers.get('content-length'), 0)) return false;
  try {
    return (await readLimited(request.body, 0)) !== undefined;
  } catch {
    return false;
  }
}

async function responseObject(
  response: Response,
  maxBytes: number = MAX_RESPONSE_BYTES,
): Promise<JsonObject | undefined> {
  const bytes = await readLimited(response.body, maxBytes);
  if (!bytes) return undefined;
  const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  return isJsonObject(result) ? result : undefined;
}

function readCapabilities(
  value: Record<string, unknown>,
  context: TrustedContext,
): StudioCapabilities | undefined {
  const { appId, environmentId, tenantId, actorId, contractDigest } = value;
  if (
    typeof appId !== 'string' ||
    appId.length > 64 ||
    !SLUG.test(appId) ||
    typeof environmentId !== 'string' ||
    !UUID.test(environmentId) ||
    tenantId !== context.tenantId ||
    actorId !== context.actor.id ||
    (contractDigest !== null &&
      (typeof contractDigest !== 'string' || !DIGEST.test(contractDigest)))
  ) {
    return undefined;
  }
  return { appId, environmentId, tenantId, actorId, contractDigest };
}

/** The control plane's `preview.data` (the environment's publish policy), if it says. */
function readPreviewData(value: Record<string, unknown>): string | undefined {
  const preview = value['preview'];
  if (typeof preview !== 'object' || preview === null) return undefined;
  const data: unknown = Reflect.get(preview, 'data');
  return typeof data === 'string' ? data : undefined;
}

function readDraft(value: Record<string, unknown>): StudioDraft | undefined {
  const { featureId, draftId, slug, revision, sourceDigest } = value;
  if (
    typeof featureId !== 'string' ||
    !UUID.test(featureId) ||
    typeof draftId !== 'string' ||
    !UUID.test(draftId) ||
    typeof slug !== 'string' ||
    slug.length > 80 ||
    !SLUG.test(slug) ||
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof sourceDigest !== 'string' ||
    !DIGEST.test(sourceDigest)
  ) {
    return undefined;
  }
  return { featureId, draftId, slug, revision, sourceDigest };
}

function upstreamError(status: number, exchange: boolean): Response {
  if (exchange && (status === 403 || status === 404)) {
    return studioResponse(403, { code: 'studio_not_enabled' });
  }
  if (!exchange && status === 404) return studioResponse(404, { code: 'not_found' });
  return studioResponse(503, { code: 'studio_unavailable' });
}

/** Server-only Studio relay. Browser requests never receive or control management credentials. */
export function createStudioHandlers(options: StudioOptions): StudioHandlers {
  const origin = new URL(options.allowedOrigin);
  const base = new URL(options.controlPlane.url);
  const secure = base.protocol === 'https:';
  const loopback = base.hostname === '127.0.0.1' || base.hostname === '[::1]';
  if (
    (origin.protocol !== 'https:' && origin.protocol !== 'http:') ||
    origin.origin !== options.allowedOrigin ||
    (!secure && (base.protocol !== 'http:' || !loopback)) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !BEARER.test(options.controlPlane.brokerToken)
  ) {
    throw new TypeError('Invalid Studio origin or control plane configuration');
  }

  const prefix = `${base.origin}${base.pathname.replace(/\/+$/, '')}/api/v1/studio`;
  const brokerToken = options.controlPlane.brokerToken;
  const agent = secure
    ? new Agent({ keepAlive: true, ...secureTlsOptions(options.controlPlane.tls) })
    : undefined;

  function send(
    method: 'GET' | 'POST',
    path: string,
    token: string,
    signal: AbortSignal,
    payload?: unknown,
  ): Promise<Response> {
    const body = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload));
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
    };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(body.byteLength);
    }
    const url = `${prefix}/${path}`;
    return agent
      ? httpsRequest(url, { method, headers, signal, ...(body ? { body } : {}) }, agent)
      : fetch(url, { method, headers, redirect: 'manual', signal, ...(body ? { body } : {}) });
  }

  /**
   * The host author of this request and a fresh one-time Studio session for them, or the
   * response that refuses it (not an administrator, a page rendered for another tenant or actor,
   * the tenant not enabled).
   */
  async function open(
    request: Request,
    need: StudioNeed = 'author',
  ): Promise<StudioSession | Response> {
    const author = resolvedAuthor(await options.resolveAuthor(request));
    const context = author?.context;
    if (
      !author ||
      !context ||
      !context.actor.roles.includes('admin') ||
      !OPAQUE_ID.test(context.tenantId) ||
      !OPAQUE_ID.test(context.actor.id)
    ) {
      return studioResponse(403, { code: 'studio_author_required' });
    }
    // Checked before the exchange: a page rendered for another tenant or actor causes no
    // session, lookup or write.
    const instance = request.headers.get(STUDIO_INSTANCE_HEADER);
    if (instance !== null && instance !== studioInstanceFor(context)) {
      return studioResponse(409, { code: 'studio_context_changed' });
    }
    // Drafting, publishing and restoring re-check the host's eligibility now, whatever the page
    // showed.
    if (need === 'reader' && !author.canDraft && !author.canPublish) {
      return studioResponse(403, { code: 'studio_publisher_required' });
    }
    if (need === 'drafter' && !author.canDraft) {
      return studioResponse(403, { code: 'studio_drafter_required' });
    }
    if (need === 'publisher' && !author.canPublish) {
      return studioResponse(403, { code: 'studio_publisher_required' });
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]);
    const exchange = await send('POST', 'sessions', brokerToken, signal, {
      tenantExternalId: context.tenantId,
      actorId: context.actor.id,
      role: 'admin',
      nonce: randomBytes(32).toString('hex'),
      audience: 'studio',
    });
    if (!exchange.ok) {
      await exchange.body?.cancel();
      return upstreamError(exchange.status, true);
    }
    const session = await responseObject(exchange);
    const token = session?.['token'];
    if (typeof token !== 'string' || !BEARER.test(token)) {
      return studioResponse(503, { code: 'studio_unavailable' });
    }
    return {
      context,
      canDraft: author.canDraft,
      canPublish: author.canPublish,
      token,
      signal,
    };
  }

  const streams = createTurnStreams();

  const authoringOn = options.authoring
    ? {
        features: options.authoringFeatures ? [...options.authoringFeatures] : null,
        blank: options.authoringBlank === true,
        places: [...(options.authoring.places ?? [])],
      }
    : null;

  return {
    async handle(request, segments): Promise<Response> {
      if (!allowedRequest(request, origin.origin))
        return studioResponse(403, { code: 'forbidden' });
      const authoring = authoringOperation(request.method, segments);
      if (authoring) {
        if (!options.authoring) return studioResponse(404, { code: 'not_found' });
        if (new URL(request.url).search) return studioResponse(400, { code: 'bad_request' });
        return handleAuthoring({
          request,
          operation: authoring,
          engine: options.authoring,
          open,
          send,
          respond: studioResponse,
          streams,
          preview: options.preview,
        });
      }
      const target = operation(request.method, segments);
      if (!target) return studioResponse(404, { code: 'not_found' });
      if (new URL(request.url).search) return studioResponse(400, { code: 'bad_request' });
      const bodyKind = target.publishing?.body;
      const payload = bodyKind ? await readPublishingBody(request, bodyKind) : undefined;
      if (bodyKind ? !payload : !(await isEmptyBody(request))) {
        return studioResponse(400, { code: 'bad_request' });
      }

      try {
        const need: StudioNeed =
          target.publishing?.publishes === true ? 'publisher' : (target.need ?? 'author');
        const session = await open(request, need);
        if (session instanceof Response) return session;
        const { context, token, signal } = session;

        const result = await send(target.method, target.path, token, signal, payload);
        if (target.publishing && result.status === 409) {
          const refusal = readRefusal(await responseObject(result));
          return refusal
            ? studioResponse(409, refusal)
            : studioResponse(503, { code: 'studio_unavailable' });
        }
        if (!result.ok) {
          await result.body?.cancel();
          return upstreamError(result.status, false);
        }
        if (target.publishing) {
          const body = await responseObject(result, target.publishing.maxResponseBytes);
          return body && target.publishing.accepts(body, context)
            ? studioResponse(result.status === 201 ? 201 : 200, body)
            : studioResponse(503, { code: 'studio_unavailable' });
        }
        const body = await responseObject(result);
        if (target.path === 'capabilities') {
          const found = body && readCapabilities(body, context);
          if (!found) return studioResponse(503, { code: 'studio_unavailable' });
          const live =
            authoringOn !== null &&
            options.preview !== undefined &&
            readPreviewData(body) === 'live-read-only';
          const bootstrap: StudioBootstrap = {
            ...found,
            instance: studioInstanceFor(context),
            canDraft: session.canDraft,
            canPublish: session.canPublish,
            authoring: authoringOn,
            preview: { data: live ? 'live-read-only' : 'synthetic' },
          };
          return studioResponse(200, bootstrap);
        }
        const data = body && readDraft(body);
        if (!data || (segments[1] && data.draftId !== segments[1])) {
          return studioResponse(503, { code: 'studio_unavailable' });
        }
        return studioResponse(result.status === 201 ? 201 : 200, data);
      } catch {
        return studioResponse(503, { code: 'studio_unavailable' });
      }
    },
  };
}
