/**
 * `eachform.handler`: one `(Request) => Response` for every same-origin Eachform route, so a host
 * mounts one catch-all route (Next.js: `app/api/eachform/[...eachform]/route.ts`) instead of
 * five. It dispatches on the path below `basePath` (default `/api/eachform`) to the per-route
 * handlers, which stay exported as the escape hatch:
 *
 * | Path                 | Method     | Handler                    |
 * | -------------------- | ---------- | -------------------------- |
 * | `slots`              | POST       | `handleSlotRequest`        |
 * | `submit`             | POST       | `handleSubmitRequest`      |
 * | `pages`              | POST       | `handlePageRequest`        |
 * | `page-submit`        | POST       | `handlePageSubmitRequest`  |
 * | `studio/<operation>` | GET, POST  | the Studio relay           |
 *
 * Anything else is a uniform 404; a known route with another method is 405. The Studio relay is
 * created on first use from the server's own `resolveContext`/`resolveUser`, the slot route's
 * first allowed origin and `EACHFORM_STUDIO_URL` / `EACHFORM_STUDIO_BROKER_TOKEN` /
 * `EACHFORM_STUDIO_CA_FILE`, unless the host passes its own (`studio.handlers`).
 */

import { readFileSync } from 'node:fs';

import type { TrustedContext } from './context.ts';
import type { EachformLogger } from './logger.ts';
import { isNavigation, navigationPage } from './navigation-page.ts';
import type { EachformUser } from './server-user.ts';
import { trustedOnly, userOfContext } from './server-user.ts';
import type { StudioPreviewSource } from './studio-preview.ts';
import { createStudioHandlers } from './studio.ts';
import type { StudioAuthoring, StudioHandlers } from './studio.ts';

/** The default route prefix of {@link EachformStudioOptions} and `eachform.handler`. */
export const DEFAULT_BASE_PATH = '/api/eachform';

/** The environment variables the built-in Studio relay reads. */
export const STUDIO_ENV = {
  url: 'EACHFORM_STUDIO_URL',
  brokerToken: 'EACHFORM_STUDIO_BROKER_TOKEN',
  caFile: 'EACHFORM_STUDIO_CA_FILE',
} as const;

/** The `studio` option of `createEachformServer`: turns the Studio relay on. */
export interface EachformStudioOptions<THost = undefined> {
  /**
   * Whether this user may also publish (make a change live for their organization) and restore,
   * besides drafting. Re-checked by the relay on every publish. Default: yes. Studio itself is
   * only for users whose roles include `admin`.
   */
  readonly canPublish?: (user: EachformUser<THost>) => boolean | Promise<boolean>;
  /** Conversational authoring (ADR-0023): the host's engine, e.g. from `@eachform/authoring`. */
  readonly authoring?: StudioAuthoring;
  /** The features the engine can refine. */
  readonly authoringFeatures?: readonly string[];
  /**
   * Your own relay (`createStudioHandlers` from `@eachform/server/studio`), or a function that
   * returns it (`undefined`: Studio is not configured, 503). Replaces the built-in one.
   */
  readonly handlers?: StudioHandlers | (() => StudioHandlers | undefined);
}

/** What the dispatcher needs from the server. */
export interface HandlerDependencies<THost> {
  readonly basePath: string;
  readonly allowedOrigins: readonly string[] | undefined;
  readonly resolveContext: ((request: Request) => unknown) | undefined;
  readonly studio: EachformStudioOptions<THost> | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly logger: Required<EachformLogger>;
  /** The server's live draft preview (E4), given to the built-in relay. */
  readonly studioPreview?: StudioPreviewSource;
  /** The POST routes by path segment: `slots`, `submit`, `pages`, `page-submit`. */
  readonly routes: ReadonlyMap<string, (request: Request) => Promise<Response>>;
}

const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } as const;

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...HEADERS, ...headers } });
}

/** The path segments below `basePath`, or undefined when the request is not under it. */
export function routeSegments(url: string, basePath: string): string[] | undefined {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return undefined;
  }
  const base = basePath.replace(/\/+$/u, '');
  if (!pathname.startsWith(`${base}/`)) return undefined;
  const rest = pathname.slice(base.length + 1).split('/');
  try {
    return rest.filter((segment) => segment !== '').map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }
}

/** Checks `basePath`: an absolute path without a trailing slash, query or dot segments. */
export function checkBasePath(basePath: string): string {
  if (!/^(\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/u.test(basePath) || /\/\.\.?(\/|$)/u.test(basePath)) {
    throw new TypeError(`basePath must be an absolute path such as ${DEFAULT_BASE_PATH}`);
  }
  return basePath;
}

/** A context the relay can use, from what `resolveContext` returned; null otherwise. */
function contextOf(value: unknown): (TrustedContext & { readonly host?: unknown }) | null {
  if (typeof value !== 'object' || value === null) return null;
  const tenantId: unknown = Reflect.get(value, 'tenantId');
  const actor: unknown = Reflect.get(value, 'actor');
  if (typeof tenantId !== 'string' || typeof actor !== 'object' || actor === null) return null;
  const id: unknown = Reflect.get(actor, 'id');
  const roles: unknown = Reflect.get(actor, 'roles');
  if (typeof id !== 'string' || !Array.isArray(roles)) return null;
  if (!roles.every((role) => typeof role === 'string')) return null;
  return { tenantId, actor: { id, roles }, host: Reflect.get(value, 'host') };
}

/** The built-in Studio relay from the server's settings and the environment, or a reason. */
function builtInStudio<THost>(deps: HandlerDependencies<THost>): StudioHandlers | string {
  const studio = deps.studio ?? {};
  const url = deps.env[STUDIO_ENV.url];
  const brokerToken = deps.env[STUDIO_ENV.brokerToken];
  const caFile = deps.env[STUDIO_ENV.caFile];
  if (!url || !brokerToken) return `${STUDIO_ENV.url} and ${STUDIO_ENV.brokerToken} are not set`;
  const origin = deps.allowedOrigins?.[0];
  if (origin === undefined) return 'slotRoute.allowedOrigins (or APP_ORIGIN) is not set';
  const resolve = deps.resolveContext;
  if (resolve === undefined) return 'neither resolveUser nor resolveContext is set';
  let ca: string | undefined;
  if (caFile) {
    try {
      ca = readFileSync(caFile, 'utf8');
    } catch {
      return `cannot read ${STUDIO_ENV.caFile}`;
    }
  }
  try {
    return createStudioHandlers({
      allowedOrigin: origin,
      controlPlane: { url, brokerToken, ...(ca === undefined ? {} : { tls: { ca } }) },
      resolveAuthor: async (request) => {
        const context = contextOf(await resolve(request));
        if (context === null) return null;
        const user = userOfContext<THost>(context);
        const canPublish = studio.canPublish ? await studio.canPublish(user) : true;
        return { context: trustedOnly(context), canPublish };
      },
      ...(studio.authoring === undefined ? {} : { authoring: studio.authoring }),
      ...(studio.authoringFeatures === undefined
        ? {}
        : { authoringFeatures: studio.authoringFeatures }),
      ...(deps.studioPreview === undefined ? {} : { preview: deps.studioPreview }),
    });
  } catch (error) {
    return error instanceof Error ? error.message : 'invalid Studio settings';
  }
}

/** Creates the dispatcher. */
export function createHandler<THost>(
  deps: HandlerDependencies<THost>,
): (request: Request) => Promise<Response> {
  let studio: StudioHandlers | undefined;
  let warned = false;

  function studioHandlers(): StudioHandlers | undefined {
    if (studio !== undefined) return studio;
    const own = deps.studio?.handlers;
    if (own !== undefined) return typeof own === 'function' ? own() : own;
    const built = builtInStudio(deps);
    if (typeof built !== 'string') {
      studio = built;
      return studio;
    }
    if (!warned) {
      warned = true;
      deps.logger.warn('eachform.studio.not_configured', { detail: built });
    }
    return undefined;
  }

  return async (request: Request): Promise<Response> => {
    const segments = routeSegments(request.url, deps.basePath);
    const [first, ...rest] = segments ?? [];
    if (first === 'studio' && deps.studio !== undefined) {
      if (request.method !== 'GET' && request.method !== 'POST') {
        return json(405, { error: 'method_not_allowed' }, { allow: 'GET, POST' });
      }
      const handlers = studioHandlers();
      if (!handlers) return json(503, { code: 'studio_not_configured' });
      return handlers.handle(request, rest);
    }
    const route = first === undefined || rest.length > 0 ? undefined : deps.routes.get(first);
    // A browser that navigates here (a form sent before the page's script ran) gets a page in
    // words, never a JSON problem; nothing runs.
    if (route !== undefined && isNavigation(request)) return navigationPage(request);
    if (route !== undefined) {
      if (request.method !== 'POST') {
        return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
      }
      return route(request);
    }
    return json(404, { error: 'not_found' });
  };
}
