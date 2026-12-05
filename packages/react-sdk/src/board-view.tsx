'use client';

/**
 * A board (ADR-0037) and its moves. A move shows at once (the card goes to its new column, marked
 * pending), then goes to the page submit route as `move`; the host re-renders the page for the
 * user, re-checks the move against the stored record and the access class, and answers the
 * refreshed page. A refusal puts the card back (the refreshed page the problem carries, or the
 * page as it was) with a plain message: a refused move never looks as if it stuck.
 *
 * Only pages move cards (the slot submit route has no moves); a board in a slot is read only.
 */

import { use, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import {
  BOARD_TEXT,
  boardRecords,
  boardTruncated,
  columnLabel,
  moveDeclared,
  placeColumns,
  targetsFrom,
} from './board-model.ts';
import type { BoardRecord } from './board-model.ts';
import type { BoardCardProps } from './board-props.ts';
import type { SubmitOutcome } from './client-types.ts';
import { SubmitRequestError } from './client-types.ts';
import type { HostComponents, KeyValueItemProps } from './components.tsx';
import type { Scope } from './expressions.ts';
import {
  IDLE,
  PanelRuntimeContext,
  applyRefreshed,
  reportFailure,
  samePanel,
  useDomId,
} from './form-runtime.ts';
import type { PanelRuntime, Status } from './form-runtime.ts';
import type { BoardNode, JsonObject } from './protocol.ts';

/** What a card shows, rendered by the tree renderer from the card's record. */
export interface CardContent {
  readonly title: string;
  readonly fields: readonly KeyValueItemProps[];
  readonly links: ReactNode;
}

export interface BoardViewProps {
  readonly board: BoardNode;
  readonly scope: Scope;
  readonly components: HostComponents;
  readonly card: (item: JsonObject) => CardContent;
}

const without = <T,>(map: ReadonlyMap<string, T>, id: string): Map<string, T> => {
  const next = new Map(map);
  next.delete(id);
  return next;
};

/** The message for a move the host refused or that did not arrive. */
function refusal(outcome: SubmitOutcome, title: string, from: string, to: string): string {
  if (outcome.kind === 'conflict') return BOARD_TEXT.stale(title);
  if (outcome.kind !== 'rejected') return BOARD_TEXT.failed(title, from);
  switch (outcome.problem.code) {
    case 'forbidden':
      return BOARD_TEXT.forbidden(title, to);
    case 'transition_not_allowed':
    case 'version_conflict':
      return BOARD_TEXT.stale(title);
    case 'not_found':
      return BOARD_TEXT.gone(title);
    default:
      return outcome.problem.detail ?? BOARD_TEXT.failed(title, from);
  }
}

/** The refreshed page a refusal carries, shown so the card sits where it really is. */
function applyRefusalPanel(runtime: PanelRuntime, outcome: SubmitOutcome): void {
  if (outcome.kind === 'ok') return;
  const { panel } = outcome.problem;
  if (panel === undefined) return;
  if (panel === null || samePanel(panel, runtime.panel)) applyRefreshed(runtime, panel);
}

/**
 * Sends one move to the page submit route. Never rejects: a failure is reported to the
 * provider's `onError` and answered as the error (or `null` for a non-error throw).
 */
async function submitMove(
  runtime: PanelRuntime,
  page: NonNullable<PanelRuntime['page']>,
  submitPageForm: NonNullable<PanelRuntime['client']['submitPageForm']>,
  boardId: string,
  record: BoardRecord,
  to: string,
): Promise<SubmitOutcome | Error | null> {
  try {
    return await submitPageForm({
      surface: page.surface,
      slug: page.slug,
      pageContext: runtime.slotContext,
      feature: runtime.panel.feature,
      pageId: runtime.panel.panelId,
      formId: boardId,
      values: {},
      expectedVersion: record.version,
      move: { record: record.id, to },
    });
  } catch (error) {
    reportFailure(runtime, error);
    return error instanceof Error ? error : null;
  }
}

/** A board: cards by column, moves through the host, honest about refusals. */
export function BoardView({ board, scope, components, card }: BoardViewProps): ReactNode {
  const runtime = use(PanelRuntimeContext);
  const domId = useDomId('eachform-board', board.id);
  const [pending, setPending] = useState<ReadonlyMap<string, string>>(new Map());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [pinned, setPinned] = useState<ReadonlySet<string>>(new Set());
  const [status, setStatus] = useState<Status>(IDLE);
  const inFlight = useRef(new Set<string>());

  const value = Object.hasOwn(scope.data, board.source) ? scope.data[board.source] : undefined;
  const records = boardRecords(board, value);
  const submitPageForm = runtime?.client.submitPageForm?.bind(runtime.client);
  const page = runtime?.page;
  const declared = board.moves !== undefined;
  const allowedForActor = runtime?.panel.boards?.[board.id]?.canMove ?? true;
  const movable = declared && allowedForActor && page !== undefined && submitPageForm !== undefined;

  const contentOf = (record: BoardRecord): CardContent => {
    const content = card(record.item);
    return content.title === '' ? { ...content, title: BOARD_TEXT.untitled } : content;
  };

  const onMove = (id: string, to: string): void => {
    const record = records.find((item) => item.id === id);
    if (!runtime || !page || !submitPageForm || !record || inFlight.current.has(id)) return;
    const title = contentOf(record).title;
    const from = columnLabel(board, record.value);
    const toLabel = columnLabel(board, to);
    if (!movable || !moveDeclared(board, record.value, to)) {
      setStatus({
        state: 'error',
        message: movable ? BOARD_TEXT.notFrom(from, toLabel) : BOARD_TEXT.notAllowed,
      });
      return;
    }
    inFlight.current.add(id);
    setPending((current) => new Map(current).set(id, to));
    setPinned((current) => new Set(current).add(id));
    setStatus({ state: 'pending', message: BOARD_TEXT.moving(title, toLabel) });
    void submitMove(runtime, page, submitPageForm, board.id, record, to).then((outcome) => {
      inFlight.current.delete(id);
      setPending((current) => without(current, id));
      if (outcome instanceof Error || outcome === null) {
        const network = outcome instanceof SubmitRequestError && outcome.code === 'network';
        setStatus({
          state: 'error',
          message: network ? BOARD_TEXT.network(title, from) : BOARD_TEXT.failed(title, from),
        });
      } else if (outcome.kind === 'ok') {
        applyRefreshed(runtime, outcome.panel);
        setStatus({
          state: 'success',
          message: outcome.message ?? BOARD_TEXT.moved(title, toLabel),
        });
      } else {
        applyRefusalPanel(runtime, outcome);
        setStatus({ state: 'error', message: refusal(outcome, title, from, toLabel) });
      }
      return outcome;
    });
  };

  const columns = placeColumns(board, records, pending, expanded, pinned).map((column) => ({
    value: column.value,
    label: column.label,
    count: column.records.length,
    hidden: column.hidden,
    expanded: expanded.has(column.value),
    onToggle: () => {
      setExpanded((current) => {
        const next = new Set(current);
        if (!next.delete(column.value)) next.add(column.value);
        return next;
      });
    },
    cards: column.shown.map((record): BoardCardProps => {
      const going = pending.get(record.id);
      return {
        ...contentOf(record),
        id: record.id,
        domId: `${domId}-card-${record.id}`,
        column: column.value,
        targets: targetsFrom(board, record.value ?? '', movable && going === undefined),
        pending: going !== undefined,
      };
    }),
  }));

  const { Board } = components;
  return (
    <Board
      id={domId}
      columns={columns}
      movable={movable}
      readOnly={declared && !movable ? BOARD_TEXT.readOnly : null}
      onMove={onMove}
      status={status}
      truncated={boardTruncated(value) ? BOARD_TEXT.truncated(records.length) : null}
    />
  );
}
