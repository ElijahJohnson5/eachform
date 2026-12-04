// The same-origin browser page route for client-side page loads (overview in `page-route.ts`).

import {
  ProtocolError,
  SCHEMAS,
  SCHEMA_BASE_URI,
  checkLimits,
  parseJson,
  validateValue,
} from '@eachform/protocol';
import type { PageResponse } from '@eachform/protocol';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { AnySchemaObject, ValidateFunction } from 'ajv/dist/2020.js';

import { ROUTE_STATUS, RouteError, authenticate, json, readBrowserPost } from './browser-route.ts';
import { newDiagnosticId, newTraceId } from './context.ts';
import { describeError } from './logger.ts';
import { lookUpSurface, resolvePageFor } from './page-route.ts';
import type { PageDependencies } from './page-route.ts';

/** Pre-parse limits of the browser page body (SDK choice, like the slot body). */
const BROWSER_PAGE_REQUEST_LIMITS = { maxBytes: 16_384, maxDepth: 16 } as const;

/** The browser's `{ surface, slug, pageContext }` body (not a protocol document). */
interface BrowserPageRequest {
  readonly surface: string;
  readonly slug: string;
  readonly pageContext: Readonly<Record<string, unknown>>;
}

const BROWSER_PAGE_REQUEST_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://eachform.invalid/server-sdk/browser-page-request.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['surface', 'slug', 'pageContext'],
  properties: {
    surface: { $ref: `${SCHEMA_BASE_URI}common.schema.json#/$defs/primitiveName` },
    slug: { $ref: `${SCHEMA_BASE_URI}common.schema.json#/$defs/pageSlug` },
    pageContext: { type: 'object' },
  },
} as const;

let compiled: ValidateFunction<BrowserPageRequest> | undefined;

function parseBrowserPageRequest(bytes: Uint8Array): BrowserPageRequest {
  checkLimits(bytes, BROWSER_PAGE_REQUEST_LIMITS);
  const value = parseJson(bytes);
  compiled ??= new Ajv2020({
    strict: true,
    allErrors: false,
    validateFormats: false,
    schemas: SCHEMAS.map((schema): AnySchemaObject => schema),
  }).compile<BrowserPageRequest>(BROWSER_PAGE_REQUEST_SCHEMA);
  if (!compiled(value)) throw new ProtocolError('schema', 'invalid browser page request');
  return value;
}

async function handle(
  deps: PageDependencies,
  request: Request,
  traceId: string,
): Promise<Response> {
  const bytes = await readBrowserPost(deps, request, BROWSER_PAGE_REQUEST_LIMITS.maxBytes);
  let body: BrowserPageRequest;
  try {
    body = parseBrowserPageRequest(bytes);
  } catch (error) {
    // Malformed bodies (including a slug that is not one URL segment) are refused before any
    // identity or installation is looked at, so this 400 says nothing about pages.
    if (error instanceof ProtocolError) throw new RouteError('bad_request', `body ${error.stage}`);
    throw error;
  }
  // Authenticate before the surface lookup (same 401 for registered and unknown surfaces).
  const { trusted, host } = await authenticate(deps, request);
  const surface = lookUpSurface(deps, body.surface, body.pageContext);
  const page = await resolvePageFor(
    deps,
    trusted,
    host,
    surface,
    body.slug,
    body.pageContext,
    traceId,
    request.signal,
  );
  if (!page) throw new RouteError('not_found', `no page ${body.slug} for this actor`, 'info');
  const response: PageResponse = { page };
  try {
    validateValue('page-response', response);
  } catch (error) {
    throw new RouteError('internal', `page-response invalid: ${describeError(error)}`, 'error');
  }
  return json(200, response);
}

/** The same-origin page route. Never throws; every failure is a JSON error response. */
export async function handlePageRequest(
  deps: PageDependencies,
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
    deps.logger[routeError.level]('eachform.page.request_failed', {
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
