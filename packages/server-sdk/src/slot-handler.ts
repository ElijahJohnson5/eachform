/**
 * Same-origin browser route for slots: `(Request) => Promise<Response>` on the Web Fetch API, so
 * any framework that speaks `Request`/`Response` can mount it.
 *
 * Request flow: method → CSRF header → same-origin (Sec-Fetch-Site, Origin) → content type →
 * size → strict JSON parse → trusted context from `resolveContext` (never the body) → known slot
 * → slot context schema → signed `resolve-slot` call → response MAC and validation → per panel
 * (`panels.ts`): only resources and actions the slot allows (host-side allowlists), only
 * collections the feature declares; `authorize` then `resolve` for resources and tenant- and
 * feature-scoped record reads, bounded; output schema checks. A panel with any failing call is
 * dropped and its diagnosticId logged; the page never breaks.
 *
 * The shared plumbing (origin checks, body limits, authentication, the runtime call) lives in
 * `browser-route.ts` and is used unchanged by the submit route.
 *
 * The browser only ever sees `{ panels }` or `{ error, diagnosticId? }`. Runtime URLs,
 * credentials, raw errors and validation messages stay in server logs.
 */

import { ProtocolError, validateValue } from '@adaptive/protocol';

import {
  DEFAULT_RESOURCE_TIMEOUT_MS,
  ROUTE_STATUS,
  RouteError,
  authenticate,
  json,
  lookUpSlot,
  readBrowserPost,
  resolveSlot,
} from './browser-route.ts';
import type { SlotHandlerDependencies } from './browser-route.ts';
import {
  BROWSER_SLOT_REQUEST_LIMITS,
  parseBrowserSlotRequest,
  validateBrowserSlotRequest,
} from './browser-slot-request.ts';
import { newDiagnosticId, newTraceId } from './context.ts';
import { describeError } from './logger.ts';
import { resolvePanels } from './panels.ts';
import type { PanelScope } from './panels.ts';
import {
  validateDraftSlotResolution,
  validateDraftSlotResponse,
  warmUpDraftValidators,
} from './phase2-draft.ts';
import type { DraftSlotResponse } from './phase2-draft.ts';

export { CSRF_HEADER, CSRF_HEADER_VALUE, validateSlotRouteOptions } from './browser-route.ts';
export type { SlotHandlerDependencies, SlotRouteOptions } from './browser-route.ts';

async function handle(
  deps: SlotHandlerDependencies,
  request: Request,
  traceId: string,
): Promise<Response> {
  const maxBodyBytes = deps.options.maxBodyBytes ?? BROWSER_SLOT_REQUEST_LIMITS.maxBytes;
  const bytes = await readBrowserPost(deps, request, maxBodyBytes);

  let body;
  try {
    body = parseBrowserSlotRequest(bytes, maxBodyBytes);
  } catch (error) {
    if (error instanceof ProtocolError) throw new RouteError('bad_request', `body ${error.stage}`);
    throw error;
  }

  // Authenticate before the slot lookup, so an anonymous caller gets the same 401 for registered
  // and unknown slots and cannot enumerate the integration surface.
  const { trusted, host } = await authenticate(deps, request);
  const slot = lookUpSlot(deps, body.slot, body.slotContext);
  const resolution = await resolveSlot(deps, request, slot, trusted, body.slotContext, traceId);

  const scope: PanelScope = {
    deps,
    slot,
    slotContext: body.slotContext,
    context: trusted,
    host,
    traceId,
    resourceTimeoutMs: deps.options.resourceTimeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS,
  };
  const response: DraftSlotResponse = { panels: await resolvePanels(scope, resolution.panels) };
  deps.logger.debug('adaptive.slot.resolved', {
    traceId,
    slot: slot.name,
    generation: resolution.generation,
    panels: response.panels.length,
    dropped: resolution.panels.length - response.panels.length,
  });
  try {
    validateDraftSlotResponse(response);
  } catch (error) {
    throw new RouteError('internal', `slot-response invalid: ${describeError(error)}`, 'error');
  }
  return json(200, response);
}

/** Compiles the routes' validators ahead of the first request (Ajv compiles lazily). */
export function warmUpSlotValidators(): void {
  const warmUps = [
    () => validateBrowserSlotRequest({}),
    () => validateValue('slot-request', {}),
    () => validateDraftSlotResolution({}),
    () => validateDraftSlotResponse({}),
    () => warmUpDraftValidators(),
  ];
  for (const warmUp of warmUps) {
    try {
      warmUp();
    } catch {
      // `{}` is invalid on purpose; only the compile matters.
    }
  }
}

/** The route handler. Never throws; every failure is a JSON error response. */
export async function handleSlotRequest(
  deps: SlotHandlerDependencies,
  request: Request,
): Promise<Response> {
  const traceId = newTraceId();
  try {
    return await handle(deps, request, traceId);
  } catch (error) {
    const routeError =
      error instanceof RouteError
        ? error
        : new RouteError('internal', describeError(error), 'error');
    const exposeDiagnostic = routeError.code === 'unavailable' || routeError.code === 'internal';
    const diagnosticId = exposeDiagnostic ? newDiagnosticId() : undefined;
    deps.logger[routeError.level]('adaptive.slot.request_failed', {
      traceId,
      diagnosticId,
      code: routeError.code,
      detail: routeError.log,
    });
    return json(
      ROUTE_STATUS[routeError.code],
      diagnosticId ? { error: routeError.code, diagnosticId } : { error: routeError.code },
      routeError.code === 'method_not_allowed' ? { allow: 'POST' } : {},
    );
  }
}
