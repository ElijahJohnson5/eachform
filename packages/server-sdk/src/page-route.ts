/**
 * Pages and navigation on host page surfaces (M2 slice 3, ADR-0015), reusing the slot machinery.
 *
 * - {@link listNavigation}: the navigation entries this actor may see. A signed
 *   `resolve-navigation` call lists the tenant's installed pages the runtime would serve; the SDK
 *   then keeps an entry only if the page's `audience` (when set) shares a role with the actor and
 *   the surface's `authorize` allows `navigate`. An outage lists nothing.
 * - {@link resolvePage}: one page by path (ADR-0039: its parents' slugs, then its own) or slug
 *   for a server-rendered route. A signed `resolve-page`
 *   call, the audience and `authorize` (`open`) checks, then the page's panel through exactly the
 *   slot panel checks and resolution (`panels.ts`: resource allowlist, resource `authorize` and
 *   `resolve`, record authorization, output schemas). No page, a denied page and a dropped panel
 *   are the same `not_found`.
 * - `handlePageRequest` (`page-browser-route.ts`): the same-origin browser route for client-side
 *   loads, with the slot route's protections (CSRF header, same origin, content type, size,
 *   strict parse, trusted context before any lookup) and a uniform 404 `{ "error": "not_found" }`.
 *
 * Navigation and direct reads are authorized independently: an entry being listed never lets a
 * page render, and a page that renders was authorized for that request.
 */

import {
  DOCUMENTS,
  PROTOCOL_VERSION,
  canonicalBytes,
  checkLimits,
  isPageSlug,
  pagePath,
  parseDocument,
  parsePagePath,
  samePagePath,
  validateValue,
} from '@eachform/protocol';
import type {
  NavigationResolution,
  PageAudience,
  PageResolution,
  PageResponse,
  ResolvedPanel,
} from '@eachform/protocol';

import { withTimeout } from './async.ts';
import {
  DEFAULT_RESOURCE_TIMEOUT_MS,
  DEFAULT_RUNTIME_TIMEOUT_MS,
  RouteError,
  splitResolvedContext,
} from './browser-route.ts';
import type { SlotHandlerDependencies } from './browser-route.ts';
import { deadlineClock } from './clock.ts';
import { buildHostContext, newDiagnosticId, newTraceId } from './context.ts';
import type { TrustedContext } from './context.ts';
import { describeError } from './logger.ts';
import { placeOf } from './page-place.ts';
import type { PagePlace } from './page-place.ts';
import { resolvePanels } from './panels.ts';
import type { PanelScope } from './panels.ts';
import type { RegisteredPageSurface } from './registry.ts';
import { awaitWarmUp, callRuntime } from './runtime-client.ts';

/** What the page functions need besides the slot route's dependencies. */
export interface PageDependencies extends SlotHandlerDependencies {
  readonly pageSurfaces: ReadonlyMap<string, RegisteredPageSurface>;
}

/** One navigation entry the actor may see. Build the link from `surface` and `slug`. */
export interface NavigationItem {
  readonly surface: string;
  readonly feature: string;
  readonly page: string;
  readonly slug: string;
  readonly title: string;
  readonly label: string;
  readonly order: number;
}

/** A page ready to render (the `page-response` page). */
export type ResolvedPageView = PageResponse['page'];

/** Result of {@link resolvePage}. */
export type PageResult =
  | {
      readonly status: 'ok';
      readonly page: ResolvedPageView;
      /** The page's own path (ADR-0039): its parents' slugs, top first, then its slug. */
      readonly path: readonly string[];
      /**
       * Whether the request named the page by its own path. When not (an old flat URL naming
       * only the slug of a page that now has parents), redirect to `path`.
       */
      readonly canonical: boolean;
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'unavailable'; readonly diagnosticId: string };

/** Options of {@link resolvePage}. */
export interface ResolvePageOptions {
  readonly surface: string;
  /**
   * The requested path (ADR-0039): `equipment/equipment-checkout` or a catch-all route's
   * segments. The page is its last slug; any path other than the page's own (or its slug alone,
   * which the host should redirect) is `not_found`. Give `path` or `slug`.
   */
  readonly path?: string | readonly string[];
  /** The page's slug alone (a flat route); `path` wins when both are given. */
  readonly slug?: string;
  /** The route context hint (e.g. `{ jobId }` from the URL); validated against the surface. */
  readonly pageContext?: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

/** Options of {@link listNavigation}. */
export interface ListNavigationOptions {
  /** One surface; default every surface registered with `navigation`. */
  readonly surface?: string;
  readonly signal?: AbortSignal;
}

/** A signed call of one of the page routes, with the response MAC and document checked. */
async function callPageRoute<N extends 'resolve-navigation' | 'resolve-page'>(
  deps: PageDependencies,
  route: N,
  request: unknown,
  traceId: string,
  signal: AbortSignal | undefined,
): Promise<N extends 'resolve-page' ? PageResolution : NavigationResolution> {
  if (!deps.runtime) throw new RouteError('unavailable', 'no runtime is configured', 'error');
  const requestDoc = route === 'resolve-page' ? 'page-request' : 'navigation-request';
  const responseDoc = route === 'resolve-page' ? 'page-resolution' : 'navigation-resolution';
  let body: Uint8Array;
  try {
    validateValue(requestDoc, request);
    body = canonicalBytes(request);
    checkLimits(body, DOCUMENTS[requestDoc]);
  } catch (error) {
    throw new RouteError('internal', `${requestDoc} invalid: ${describeError(error)}`, 'error');
  }
  await awaitWarmUp(deps.pendingWarmUp?.(), signal);
  const result = await callRuntime(deps.runtime, {
    method: 'POST',
    path: `/v1/${route}`,
    body,
    signed: true,
    deadline: deadlineClock().now() + (deps.options.runtimeTimeoutMs ?? DEFAULT_RUNTIME_TIMEOUT_MS),
    maxResponseBytes: DOCUMENTS[responseDoc].maxBytes,
    ...(signal ? { signal } : {}),
  });
  if (!result.ok) {
    const level = result.kind === 'unauthenticated_response' ? 'error' : 'warn';
    throw new RouteError('unavailable', `${route} ${result.kind}: ${result.detail}`, level);
  }
  let resolution: PageResolution | NavigationResolution;
  try {
    resolution = parseDocument(responseDoc, result.body);
  } catch (error) {
    throw new RouteError('unavailable', `${responseDoc} ${describeError(error)}`, 'warn');
  }
  if (resolution.traceId !== traceId) {
    throw new RouteError('unavailable', `${responseDoc} traceId does not match`, 'warn');
  }
  deps.observeGeneration?.(resolution.generation);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the document matches `route`
  return resolution as N extends 'resolve-page' ? PageResolution : NavigationResolution;
}

/** Whether the audience (when set) shares a role with the actor. Narrows only. */
function inAudience(audience: PageAudience | undefined, context: TrustedContext): boolean {
  return (
    audience === undefined || audience.roles.some((role) => context.actor.roles.includes(role))
  );
}

/** The surface's `authorize`, allowed only by exactly `true` within the deadline. */
export async function pageAuthorized(
  deps: PageDependencies,
  surface: RegisteredPageSurface,
  args: {
    readonly context: TrustedContext;
    readonly host: unknown;
    readonly feature: string;
    readonly page: string;
    readonly slug: string;
    readonly operation: 'navigate' | 'open';
    readonly traceId: string;
  },
): Promise<boolean> {
  const timeoutMs = deps.options.resourceTimeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS;
  try {
    const allowed = await withTimeout(
      timeoutMs,
      async (signal) =>
        surface.authorize({
          tenantId: args.context.tenantId,
          actor: args.context.actor,
          context: args.context,
          host: args.host,
          surface: surface.name,
          feature: args.feature,
          page: args.page,
          slug: args.slug,
          operation: args.operation,
          traceId: args.traceId,
          signal,
        }),
      () => new Error(`authorize timed out after ${timeoutMs} ms`),
    );
    return allowed === true;
  } catch (error) {
    deps.logger.warn('eachform.page.authorize_failed', {
      traceId: args.traceId,
      surface: surface.name,
      feature: args.feature,
      page: args.page,
      operation: args.operation,
      detail: describeError(error),
    });
    return false;
  }
}

/** The registered surface for a name, with the page context validated. */
export function lookUpSurface(
  deps: PageDependencies,
  name: string,
  pageContext: unknown,
): RegisteredPageSurface {
  const surface = deps.pageSurfaces.get(name);
  if (!surface) throw new RouteError('not_found', `page surface ${name} is not registered`);
  const problems = surface.context.check(pageContext);
  if (problems) throw new RouteError('bad_request', `pageContext ${problems.join('; ')}`);
  return surface;
}

/** A page the runtime resolved and the host admitted (audience, `authorize`), not yet served. */
export interface AdmittedPage {
  readonly slug: string;
  readonly title: string;
  readonly panel: ResolvedPanel;
  /** The pages above it and its feature's parents (ADR-0039). */
  readonly place: PagePlace;
}

/**
 * The page for (surface, slug) as the runtime resolves it for this tenant now, admitted by the
 * page's audience and the surface's `authorize` (`open`), or `undefined`. Its panel has not been
 * checked or served yet (see {@link pageScope}).
 *
 * @throws {RouteError} `unavailable` when the runtime cannot answer
 */
export async function admitPage(
  deps: PageDependencies,
  context: TrustedContext,
  host: unknown,
  surface: RegisteredPageSurface,
  slug: string,
  pageContext: Readonly<Record<string, unknown>>,
  traceId: string,
  signal: AbortSignal | undefined,
): Promise<AdmittedPage | undefined> {
  const fields = { traceId, surface: surface.name, slug };
  const resolution = await callPageRoute(
    deps,
    'resolve-page',
    {
      protocol: PROTOCOL_VERSION,
      surface: surface.name,
      surfaceVersion: surface.version,
      slug,
      context: buildHostContext(deps.appId, deps.environment, context, traceId),
      pageContext,
    },
    traceId,
    signal,
  );
  const page = resolution.page;
  if (!page) return undefined;
  const panel: ResolvedPanel = page.panel;
  const subject = { ...fields, feature: panel.feature, page: panel.panelId };
  if (page.slug !== slug) {
    deps.logger.warn('eachform.page.withheld', { ...subject, reason: 'slug_mismatch' });
    return undefined;
  }
  if (!inAudience(page.audience, context)) {
    deps.logger.info('eachform.page.withheld', { ...subject, reason: 'audience' });
    return undefined;
  }
  const allowed = await pageAuthorized(deps, surface, {
    context,
    host,
    feature: panel.feature,
    page: panel.panelId,
    slug,
    operation: 'open',
    traceId,
  });
  if (!allowed) {
    deps.logger.info('eachform.page.withheld', { ...subject, reason: 'unauthorized' });
    return undefined;
  }
  return { slug: page.slug, title: page.title, panel, place: placeOf(page) };
}

/**
 * The panel scope of a page: the surface's resource allowlist (as a slot) and its access
 * classes for records (ADR-0016).
 */
export function pageScope(
  deps: PageDependencies,
  surface: RegisteredPageSurface,
  pageContext: Readonly<Record<string, unknown>>,
  context: TrustedContext,
  host: unknown,
  traceId: string,
): PanelScope {
  return {
    deps,
    slot: surface.slot,
    slotContext: pageContext,
    context,
    host,
    traceId,
    resourceTimeoutMs: deps.options.resourceTimeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS,
    page: surface,
  };
}

/**
 * The page for (surface, slug), checked and resolved for this actor, or `not_found`.
 *
 * @throws {RouteError} `unavailable` when the runtime cannot answer
 */
export async function resolvePageFor(
  deps: PageDependencies,
  context: TrustedContext,
  host: unknown,
  surface: RegisteredPageSurface,
  slug: string,
  pageContext: Readonly<Record<string, unknown>>,
  traceId: string,
  signal: AbortSignal | undefined,
): Promise<ResolvedPageView | undefined> {
  const page = await admitPage(deps, context, host, surface, slug, pageContext, traceId, signal);
  if (!page) return undefined;
  const scope = pageScope(deps, surface, pageContext, context, host, traceId);
  const [served] = await resolvePanels(scope, [page.panel]);
  if (!served) return undefined;
  return { slug: page.slug, title: page.title, ...page.place, panel: served };
}

/**
 * One page by slug for this actor (a server-rendered route). Never throws for runtime or host
 * failures: `unavailable` carries a diagnostic id to show; `not_found` covers no page, a page
 * withheld by the runtime, the audience or `authorize`, and a page whose data could not be
 * served.
 *
 * @throws {RouteError} `not_found` for an unregistered surface (a host programming error, not
 *   tenant state); an invalid slug or `pageContext` (from the URL) is `not_found`
 */
export async function resolvePage(
  deps: PageDependencies,
  resolved: unknown,
  options: ResolvePageOptions,
): Promise<PageResult> {
  const traceId = newTraceId();
  const pageContext = options.pageContext ?? {};
  const requested = requestedPath(options);
  const slug = requested?.at(-1);
  if (requested === undefined || slug === undefined) return { status: 'not_found' };
  const surface = deps.pageSurfaces.get(options.surface);
  if (!surface)
    throw new RouteError('not_found', `page surface ${options.surface} is not registered`);
  // The route context comes from the URL: a value the surface does not accept names no page.
  if (surface.context.check(pageContext)) return { status: 'not_found' };
  const { trusted, host } = splitResolvedContext(resolved);
  try {
    const page = await resolvePageFor(
      deps,
      trusted,
      host,
      surface,
      slug,
      pageContext,
      traceId,
      options.signal,
    );
    const path = page && pagePath(page.slug, page.parents);
    if (!page || !path) return { status: 'not_found' };
    // The page's own path, or its slug alone (a flat URL from before it had parents).
    const canonical = samePagePath(requested, path);
    if (!canonical && requested.length > 1) return { status: 'not_found' };
    return { status: 'ok', page, path, canonical };
  } catch (error) {
    const diagnosticId = newDiagnosticId();
    deps.logger.warn('eachform.page.unavailable', {
      traceId,
      diagnosticId,
      surface: surface.name,
      detail: error instanceof RouteError ? error.log : describeError(error),
    });
    return { status: 'unavailable', diagnosticId };
  }
}

/** The requested path's segments, or `undefined` when it cannot name a page. */
function requestedPath(options: ResolvePageOptions): readonly string[] | undefined {
  if (options.path !== undefined) return parsePagePath(options.path);
  return isPageSlug(options.slug) ? [options.slug] : undefined;
}

/**
 * The navigation entries this actor may see, ordered by `order`, then feature and page. Never
 * throws for runtime or host failures: an outage lists nothing (and is logged).
 */
export async function listNavigation(
  deps: PageDependencies,
  resolved: unknown,
  options: ListNavigationOptions = {},
): Promise<NavigationItem[]> {
  const { trusted, host } = splitResolvedContext(resolved);
  const surfaces = [...deps.pageSurfaces.values()].filter(
    (surface) =>
      surface.navigation !== undefined &&
      (options.surface === undefined || surface.name === options.surface),
  );
  const items: NavigationItem[] = [];
  for (const surface of surfaces) {
    const traceId = newTraceId();
    let resolution: NavigationResolution;
    try {
      // oxlint-disable-next-line no-await-in-loop -- one call per surface, few surfaces
      resolution = await callPageRoute(
        deps,
        'resolve-navigation',
        {
          protocol: PROTOCOL_VERSION,
          surface: surface.name,
          surfaceVersion: surface.version,
          context: buildHostContext(deps.appId, deps.environment, trusted, traceId),
        },
        traceId,
        options.signal,
      );
    } catch (error) {
      deps.logger.warn('eachform.navigation.unavailable', {
        traceId,
        surface: surface.name,
        detail: error instanceof RouteError ? error.log : describeError(error),
      });
      continue;
    }
    // oxlint-disable-next-line no-await-in-loop -- authorize calls are bounded per entry
    const allowed = await Promise.all(
      resolution.entries.map(
        async (entry) =>
          inAudience(entry.audience, trusted) &&
          pageAuthorized(deps, surface, {
            context: trusted,
            host,
            feature: entry.feature,
            page: entry.page,
            slug: entry.slug,
            operation: 'navigate',
            traceId,
          }),
      ),
    );
    resolution.entries.forEach((entry, index) => {
      if (allowed[index] !== true) return;
      items.push({
        surface: surface.name,
        feature: entry.feature,
        page: entry.page,
        slug: entry.slug,
        title: entry.title,
        label: entry.navigation.label,
        order: entry.navigation.order,
      });
    });
  }
  return items.toSorted(
    (a, b) =>
      a.order - b.order ||
      (a.feature < b.feature ? -1 : a.feature > b.feature ? 1 : 0) ||
      (a.page < b.page ? -1 : a.page > b.page ? 1 : 0),
  );
}
