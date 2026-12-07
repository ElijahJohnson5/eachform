/**
 * `POST authoring/conversations/<id>/preview` (E4, ADR-0030): one page of the admin's draft with
 * live data, read only. The browser names the conversation, which draft (`draft`: the saved one;
 * `working`: what a running turn of theirs is changing), the page slug (or, for a region layout
 * previewed in place on the host page, the region, ADR-0031) and the route context; never a
 * resource, collection or tenant. The relay:
 *
 * 1. opens a Studio session (admin only) and asks the control plane whether the environment's
 *    publish policy allows live previews (`preview.data`, ADR-0028): anything but
 *    `live-read-only`, or no answer, is a refusal: the browser keeps sample data;
 * 2. reads the conversation with a fresh session (tenant-checked), and has the engine lower and
 *    check its draft (`view`), or takes the running turn's latest provisional preview;
 * 3. hands the page, the installed revision's storage and the context to the host's preview
 *    source (`studio-preview.ts`), which reads as the admin with the host's own checks.
 *
 * Only reads go to the control plane (two GETs without bodies); the live data goes back to this
 * browser only and is never logged.
 */

import type { FeatureStorage } from '@eachform/protocol';

import { isJsonObject } from './json-data.ts';
import type { JsonObject } from './json-data.ts';
import { readLimited } from './streams.ts';
import { UUID, readConversation } from './studio-authoring.ts';
import type { AuthoringConversation, StudioAuthoring } from './studio-authoring.ts';
import type {
  StudioPreviewPage,
  StudioPreviewRefusal,
  StudioPreviewSource,
} from './studio-preview.ts';
import type { StudioNeed, StudioSession } from './studio-session.ts';
import { CONTROL_PLANE_TIMEOUT_MS, readObject } from './studio-turn-save.ts';
import type { TurnStreams } from './studio-turn-stream.ts';

/** What the preview operation needs of the relay (a subset of the authoring relay's). */
export interface PreviewRelayDeps {
  readonly request: Request;
  readonly engine: StudioAuthoring;
  readonly open: (request: Request, need: StudioNeed) => Promise<StudioSession | Response>;
  readonly send: (
    method: 'GET' | 'POST',
    path: string,
    token: string,
    signal: AbortSignal,
    payload?: unknown,
  ) => Promise<Response>;
  readonly respond: (status: number, body: unknown) => Response;
  readonly streams: TurnStreams;
  readonly preview?: StudioPreviewSource | undefined;
}

const MAX_BODY_BYTES = 8 * 1024;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** The contract's `primitiveName` (a region is a slot). */
const REGION = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/;
const MAX_CONTEXT_MEMBERS = 16;

/** What the browser sends. */
export interface PreviewBody {
  readonly source: 'draft' | 'working';
  /** With `working`: the running turn. */
  readonly turnId?: string;
  /** Exactly one of `slug` (a page) and `region` (a region layout). */
  readonly slug?: string;
  readonly region?: string;
  /** Scalars only (a route context), validated again by the page surface. */
  readonly pageContext: JsonObject;
}

const REFUSAL_TEXT: Readonly<Record<StudioPreviewRefusal | 'preview_not_live', string>> = {
  preview_not_live: 'This organization previews drafts with sample data.',
  invalid_tree: 'This draft page can’t be previewed with your data.',
  resource_not_authorable:
    'This draft reads something Studio can’t preview with your data. Sample data still works.',
  resource_not_allowed: 'This draft reads something this page can’t show.',
  collection_not_allowed: 'This draft keeps records this page can’t show.',
};

function scalar(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

/** The exact preview body; `undefined` for anything else. */
export async function readPreviewBody(request: Request): Promise<PreviewBody | undefined> {
  let value: unknown;
  try {
    const bytes = await readLimited(request.body, MAX_BODY_BYTES);
    if (!bytes) return undefined;
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
  if (!isJsonObject(value)) return undefined;
  const { source, turnId, slug, region, pageContext } = value;
  const keys = Object.keys(value);
  const allowed = source === 'working' ? 4 : 3;
  const target =
    typeof slug === 'string' && slug.length <= 64 && SLUG.test(slug) && region === undefined
      ? { slug }
      : typeof region === 'string' &&
          region.length <= 128 &&
          REGION.test(region) &&
          slug === undefined
        ? { region }
        : undefined;
  if (
    (source !== 'draft' && source !== 'working') ||
    keys.length !== allowed ||
    (source === 'working' ? typeof turnId !== 'string' || !UUID.test(turnId) : 'turnId' in value) ||
    target === undefined ||
    !isJsonObject(pageContext) ||
    Object.keys(pageContext).length > MAX_CONTEXT_MEMBERS ||
    !Object.values(pageContext).every(scalar)
  ) {
    return undefined;
  }
  return source === 'working' && typeof turnId === 'string'
    ? { source, turnId, ...target, pageContext }
    : { source, ...target, pageContext };
}

function member(value: unknown, key: string): unknown {
  return isJsonObject(value) ? value[key] : undefined;
}

/** The surface a saved plan puts page `id` on, if a plan of the conversation has it. */
function surfaceOf(conversation: AuthoringConversation, id: string): string | null {
  for (const plan of [conversation.draft?.plan, conversation.base.plan]) {
    const surface = member(member(member(plan, 'pages'), id), 'surface');
    if (typeof surface === 'string') return surface;
  }
  return null;
}

/** The installed revision's storage, when the conversation refines what is installed now. */
function installedStorage(view: JsonObject): FeatureStorage | null {
  if (member(member(view, 'conversation'), 'current') !== true) return null;
  const storage = member(member(member(view, 'installed'), 'preview'), 'storage');
  const collections = member(storage, 'collections');
  if (!isJsonObject(storage) || storage['protocol'] !== 1 || !isJsonObject(collections)) {
    return null;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the engine lowered and checked it
  return storage as unknown as FeatureStorage;
}

/** One live preview request through the relay (see the module). */
export async function previewPage(deps: PreviewRelayDeps, id: string): Promise<Response> {
  const { request, respond, send, engine, streams } = deps;
  const body = await readPreviewBody(request);
  if (!body) return respond(400, { code: 'bad_request' });
  if (!deps.preview) return respond(404, { code: 'not_found' });
  const unavailable = () => respond(503, { code: 'studio_unavailable' });
  const refuse = (code: StudioPreviewRefusal | 'preview_not_live') =>
    respond(409, { code, message: REFUSAL_TEXT[code] });
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS)]);

  try {
    // The saved draft is for anyone who may draft or publish; a running turn's changes are only
    // ever its own author's, a drafter's.
    const need = body.source === 'draft' ? 'reader' : 'drafter';
    // Sessions are single-use: one for the policy, a fresh one for the conversation.
    const first = await deps.open(request, need);
    if (first instanceof Response) return first;
    const { context } = first;
    const capabilities = await send('GET', 'capabilities', first.token, signal);
    if (!capabilities.ok) {
      await capabilities.body?.cancel();
      return unavailable();
    }
    const policy = member(member(await readObject(capabilities), 'preview'), 'data');
    if (policy !== 'live-read-only') return refuse('preview_not_live');

    const second = await deps.open(request, need);
    if (second instanceof Response) return second;
    if (
      second.context.tenantId !== context.tenantId ||
      second.context.actor.id !== context.actor.id
    ) {
      return respond(409, { code: 'studio_context_changed' });
    }
    const answered = await send('GET', `conversations/${id}`, second.token, signal);
    if (!answered.ok) {
      await answered.body?.cancel();
      return answered.status === 404 ? respond(404, { code: 'not_found' }) : unavailable();
    }
    const conversation = readConversation(await readObject(answered), context, id);
    if (!conversation) return unavailable();
    const view = engine.view(conversation);

    const preview =
      body.source === 'draft'
        ? member(member(view, 'draft'), 'preview')
        : streams.latestPreview(body.turnId ?? '', {
            tenant: context.tenantId,
            actor: context.actor.id,
            conversation: id,
          });
    if (!isJsonObject(preview)) return respond(404, { code: 'not_found' });
    if (preview['feature'] !== conversation.feature) return unavailable();
    const page =
      body.region === undefined
        ? draftPage(conversation, preview, body)
        : draftRegion(conversation, preview, body.region);
    if (!page) return respond(404, { code: 'not_found' });
    const result = await deps.preview({
      request,
      author: context,
      page,
      pageContext: body.pageContext,
      installed: installedStorage(view),
      signal,
    });
    switch (result.kind) {
      case 'ok':
        return respond(200, { page: result.page });
      case 'region':
        return respond(200, { region: result.region });
      case 'not_found':
        return respond(404, { code: 'not_found' });
      case 'refused':
        return refuse(result.code);
      case 'context_changed':
        return respond(409, { code: 'studio_context_changed' });
      default:
        return unavailable();
    }
  } catch {
    return unavailable();
  }
}

/** The draft page the body names by slug. */
function draftPage(
  conversation: AuthoringConversation,
  preview: JsonObject,
  body: PreviewBody,
): StudioPreviewPage | undefined {
  const pages = Array.isArray(preview['pages']) ? preview['pages'] : [];
  const found = pages.find((page) => member(page, 'slug') === body.slug);
  const pageId = member(found, 'id');
  const title = member(found, 'title');
  const audience = member(found, 'audience');
  // A panel the draft puts in a host slot previews in that slot.
  const slot = member(found, 'slot');
  if (!isJsonObject(found) || typeof pageId !== 'string' || typeof title !== 'string') {
    return undefined;
  }
  return {
    feature: conversation.feature,
    id: pageId,
    slug: body.slug ?? '',
    title,
    surface: typeof slot === 'string' ? slot : surfaceOf(conversation, pageId),
    audience:
      Array.isArray(audience) && audience.every((role) => typeof role === 'string')
        ? audience
        : null,
    tree: found['tree'],
  };
}

/** The draft's layout of `region` (the engine's preview lists one per reshaped region). */
function draftRegion(
  conversation: AuthoringConversation,
  preview: JsonObject,
  region: string,
): StudioPreviewPage | undefined {
  const regions = Array.isArray(preview['regions']) ? preview['regions'] : [];
  const found = regions.find((entry) => member(entry, 'region') === region);
  const panelId = member(found, 'id');
  if (!isJsonObject(found) || typeof panelId !== 'string') return undefined;
  return {
    feature: conversation.feature,
    id: panelId,
    slug: '',
    title: '',
    surface: region,
    audience: null,
    tree: found['tree'],
    region: true,
  };
}
