/**
 * A board move (ADR-0038): one card of a page's board moved to another column, through the
 * page submit route (`page-submit-request` with `move`). Everything the page submit route
 * established first stays: same-origin protections, identity from the session, the page
 * re-resolved through the runtime and admitted again, the host-side panel checks. Then:
 *
 * 1. the board by id, which must declare moves (`not_found` otherwise);
 * 2. **the render gate**: the page as it renders for this user now; the record must be one of
 *    the cards the board shows them (its list query, under the access class's `list` and
 *    per-record `read`), so a move never reaches a record the user cannot see on this board;
 * 3. the stored record (never a value from the browser), at the version the browser saw
 *    (`version_conflict` with the current record and the refreshed page otherwise);
 * 4. a move of the board from the stored value to `to` (`transition_not_allowed` otherwise:
 *    the card is no longer where the browser thought, or the board never allowed that move);
 * 5. the access class's `transition` on the record's **stored** anchor (roles, then the host's
 *    rule; `forbidden` or `unavailable`);
 * 6. only the board's field changes, validated and written with compare-and-set; the write's
 *    attempt tag comes from the idempotency key, so a transport retry finds its own write.
 *
 * Refusals carry the refreshed page so the browser shows where the card really is. Every write
 * and refusal is audited with the trigger `{ kind: 'board', id }`.
 */

import type {
  BoardNode,
  FormNode,
  PageSubmitRequest,
  ResolvedPanel,
  SlotPanel,
} from '@eachform/protocol';
import { validateValue } from '@eachform/protocol';

import { RouteError } from './browser-route.ts';
import type { JsonObject } from './json-data.ts';
import { describeError } from './logger.ts';
import type { PageDependencies } from './page-route.ts';
import { PanelDrop, anchorOf, authorizeAccess, pageAccess } from './panels.ts';
import type { CheckedPanel, PanelScope } from './panels.ts';
import { StorageConflictError } from './storage/errors.ts';
import type { FeatureRecord } from './storage/record.ts';
import { actorFields, auditSubmit } from './submit-audit.ts';
import type { SubmitTrail } from './submit-audit.ts';
import { Conflict, Refused, attemptTag, sameWrite, storageFailure } from './submit-handler.ts';

/** One board move, as established by the page submit route. */
export interface MoveContext {
  readonly deps: PageDependencies;
  readonly trail: SubmitTrail;
  readonly scope: PanelScope;
  readonly panel: ResolvedPanel;
  readonly checked: CheckedPanel;
  readonly body: PageSubmitRequest & { readonly move: NonNullable<PageSubmitRequest['move']> };
  readonly board: BoardNode;
  /** The page panel as it renders now, or `undefined`. */
  readonly refresh: () => Promise<SlotPanel | undefined>;
}

/** A stand-in form for storage failure mapping: a board has no fields to name. */
function boardForm(board: BoardNode): FormNode {
  return {
    type: 'form',
    id: board.id,
    submit: { saveRecord: { collection: '', id: '' } },
    children: [],
  };
}

/** The ids of the cards the board shows in `panel`. */
function shownIds(panel: SlotPanel, board: BoardNode): Set<string> {
  const value = Object.hasOwn(panel.data, board.source) ? panel.data[board.source] : undefined;
  const items = value !== null && value !== undefined ? value['items'] : undefined;
  const ids = new Set<string>();
  for (const item of Array.isArray(items) ? (items as unknown[]) : []) {
    const id: unknown =
      typeof item === 'object' && item !== null && 'id' in item ? item.id : undefined;
    if (typeof id === 'string') ids.add(id);
  }
  return ids;
}

/** The collection of the board's list query. */
function boardCollection(panel: ResolvedPanel, board: BoardNode): string {
  const source = Object.hasOwn(panel.tree.data, board.source)
    ? panel.tree.data[board.source]
    : undefined;
  if (source === undefined || !('query' in source)) {
    throw new RouteError('not_found', 'the board reads no query');
  }
  return source.query.collection;
}

/** A refusal that carries the page as it renders now. */
async function refused(
  context: MoveContext,
  code: 'forbidden' | 'transition_not_allowed' | 'not_found',
  log: string,
): Promise<Refused> {
  return new Refused(code, log, { panel: (await context.refresh()) ?? null });
}

/**
 * Runs a board move and answers like a form submit: 200 with the refreshed page, or a problem.
 *
 * @throws {RouteError} every refusal (the route answers and audits it)
 */
export async function runMove(context: MoveContext): Promise<Response> {
  const { deps, trail, scope, panel, checked, body, board } = context;
  const { record: id, to } = body.move;
  if (board.moves === undefined) throw new RouteError('not_found', 'the board has no moves');
  if (Object.keys(body.values).length > 0) {
    throw new RouteError('bad_request', 'a board move sends no values');
  }
  const expected = body.expectedVersion;
  if (typeof expected !== 'number') {
    throw new RouteError('bad_request', 'expectedVersion (a number) is required to move');
  }
  const collection = boardCollection(panel, board);
  trail.record = { collection, id };

  // The render gate first: the user must see this card on this board now.
  const rendered = await context.refresh();
  if (!rendered) throw new RouteError('not_found', 'the page does not render for this user');
  if (!shownIds(rendered, board).has(id)) {
    throw new Refused('not_found', 'the board does not show this record to this user', {
      panel: rendered,
    });
  }

  const store = checked.store;
  if (!store) throw new RouteError('unavailable', 'storage is not configured', 'error');
  const access = pageAccess(checked, collection);
  const records = store.collection(collection);
  const form = boardForm(board);
  let stored: FeatureRecord | null;
  try {
    stored = await records.get(id);
  } catch (error) {
    throw storageFailure(error, form);
  }
  if (!stored) throw await refused(context, 'not_found', 'the record does not exist');

  const attempt = attemptTag(body.idempotencyKey);
  const actorId = scope.context.actor.id;
  const record: JsonObject = { ...stored.body, [board.field]: to };
  // A transport retry of this attempt finds its own write.
  const replay = sameWrite(stored, expected, actorId, record, attempt);
  if (!replay) {
    if (stored.version !== expected) {
      throw new Conflict(`expected ${expected}`, {
        current: { version: stored.version, value: stored.body },
        panel: (await context.refresh()) ?? null,
      });
    }
    const current = stored.body[board.field];
    const allowed =
      typeof current === 'string' &&
      board.moves.some((move) => move.to === to && move.from.includes(current));
    if (!allowed) {
      throw await refused(
        context,
        'transition_not_allowed',
        `no move from ${JSON.stringify(current) ?? 'nothing'}`,
      );
    }
  }
  // The host decides on the stored anchor, never on one the browser or the runtime names.
  const anchor = anchorOf(stored, access.anchor);
  if (anchor === null) throw await refused(context, 'not_found', 'the record has no anchor');
  try {
    await authorizeAccess(scope, panel.feature, collection, access, 'transition', anchor, id);
  } catch (error) {
    if (!(error instanceof PanelDrop)) throw error;
    if (error.reason === 'record_unauthorized') {
      throw (await refused(context, 'forbidden', 'access class refused transition')).saying(
        error.said,
      );
    }
    throw new RouteError('unavailable', `access class: ${error.reason}`, 'error');
  }

  let version = stored.version;
  if (!replay) {
    try {
      await records.validate(record);
    } catch (error) {
      throw storageFailure(error, form);
    }
    try {
      ({ version } = await records.save(id, record, { expectedVersion: expected, attempt }));
    } catch (error) {
      if (!(error instanceof StorageConflictError)) throw storageFailure(error, form);
      const now = error.current;
      if (now === null || !sameWrite(now, expected, actorId, record, attempt)) {
        throw new Conflict(`expected ${expected}`, {
          current: now ? { version: now.version, value: now.body } : null,
          panel: (await context.refresh()) ?? null,
        });
      }
      ({ version } = now);
    }
  }
  trail.record = { collection, id, version };
  deps.logger.info('eachform.page_submit.card_moved', {
    traceId: scope.traceId,
    ...actorFields(trail),
    feature: panel.feature,
    page: panel.panelId,
    board: board.id,
    collection,
    version,
    replayed: replay,
  });
  await auditSubmit(deps, trail, scope.traceId, replay ? 'replayed' : 'written');
  const refreshed = await context.refresh();
  const result = { panel: refreshed ?? null };
  try {
    validateValue('submit-response', result);
  } catch (error) {
    throw new RouteError('internal', `submit-response invalid: ${describeError(error)}`, 'error');
  }
  return new Response(JSON.stringify(result), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}
