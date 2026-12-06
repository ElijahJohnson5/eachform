'use client';

/**
 * The default `Board` component (ADR-0038), in the `eachform-board` styles
 * (`default-styles-board.ts`). Lanes side by side (scrolling sideways, one lane at a time on a
 * phone), cards with a grip and a "Move to…" menu. Three ways to move a card, all ending in the
 * same `onMove`:
 *
 * - **Pointer**: drag the grip to a lane. While dragging, the lanes the card may go to are
 *   outlined ("Drop to move to Done"); the others are dimmed with the reason.
 * - **Keyboard**: on the grip, Space or Enter picks the card up, Left and Right choose a lane
 *   (announced, with the reason when it is refused), Space or Enter drops, Escape cancels.
 * - **Menu**: "Move to…" lists every other lane, refused ones disabled with the reason.
 *
 * Hosts replace it through `components.Board`; the props contract is `BoardProps`.
 */

import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react';

import { usePointerDrag } from './board-drag.ts';
import type { PointerDrag } from './board-drag.ts';
import { MoveMenu } from './board-menu.tsx';
import { BOARD_TEXT } from './board-model.ts';
import type { BoardCardProps, BoardColumnProps, BoardProps } from './board-props.ts';
import { NOT_SET } from './summary-format.ts';

export { BOARD_TEXT } from './board-model.ts';

/** How a lane takes the card being moved. */
type LaneState = 'home' | 'valid' | 'invalid';

interface Moving {
  readonly card: BoardCardProps;
  readonly over: string | null;
  readonly pointer: PointerDrag | null;
}

function laneState(moving: Moving | null, lane: string): LaneState | null {
  if (moving === null) return null;
  if (lane === moving.card.column) return 'home';
  return moving.card.targets.some((target) => target.value === lane && target.allowed)
    ? 'valid'
    : 'invalid';
}

function Grip(): ReactNode {
  return (
    <svg viewBox="0 0 10 16" width="10" height="16" aria-hidden="true" focusable="false">
      {[3, 8, 13].map((y) => (
        <g key={y}>
          <circle cx="2.5" cy={y} r="1.4" />
          <circle cx="7.5" cy={y} r="1.4" />
        </g>
      ))}
    </svg>
  );
}

interface CardViewProps {
  readonly card: BoardCardProps;
  readonly movable: boolean;
  readonly picked: boolean;
  readonly dragging: boolean;
  readonly instructions: string;
  readonly onGripKey: (event: KeyboardEvent<HTMLButtonElement>, card: BoardCardProps) => void;
  readonly onGripBlur: () => void;
  readonly onGripDown: (event: PointerEvent<HTMLButtonElement>, card: string) => void;
  readonly onMove: (card: BoardCardProps, to: string) => void;
}

function CardView(props: CardViewProps): ReactNode {
  const { card, movable, picked, dragging } = props;
  const titleId = `${card.domId}-title`;
  const hasFoot = card.links !== null || movable;
  return (
    <li
      className="eachform-board__card"
      data-board-card=""
      aria-labelledby={titleId}
      {...(card.pending ? { 'data-pending': '' } : {})}
      {...(picked ? { 'data-picked': '' } : {})}
      {...(dragging ? { 'data-dragging': '' } : {})}
    >
      <div className="eachform-board__card-head">
        {movable ? (
          <button
            type="button"
            id={`${card.domId}-grip`}
            className="eachform-board__grip"
            aria-label={BOARD_TEXT.grip(card.title)}
            aria-describedby={props.instructions}
            aria-pressed={picked}
            disabled={card.pending}
            onKeyDown={(event) => {
              props.onGripKey(event, card);
            }}
            onBlur={props.onGripBlur}
            onPointerDown={(event) => {
              props.onGripDown(event, card.id);
            }}
          >
            <Grip />
          </button>
        ) : null}
        <p id={titleId} className="eachform-board__title" dir="auto">
          {card.title}
        </p>
      </div>
      {card.fields.length === 0 ? null : (
        <dl className="eachform-board__fields">
          {card.fields.map((field, index) => (
            // Fields have no identity beyond their position in the tree.
            // oxlint-disable-next-line react/no-array-index-key
            <div key={index} className="eachform-board__field">
              <dt dir="auto">{field.label}</dt>
              <dd dir="auto" {...(field.kind === undefined ? {} : { 'data-kind': field.kind })}>
                {field.value === '' ? (
                  // No value: the dash key-value rows show for one, and words for screen readers.
                  <>
                    <span aria-hidden="true" className="eachform-board__unset">
                      —
                    </span>
                    <span className="eachform-board__sr">{NOT_SET}</span>
                  </>
                ) : field.href === undefined ? (
                  field.value
                ) : (
                  <a href={field.href}>{field.value}</a>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {hasFoot ? (
        <div className="eachform-board__card-foot">
          <div className="eachform-board__links">{card.links}</div>
          {movable ? (
            <MoveMenu
              id={`${card.domId}-move`}
              title={card.title}
              targets={card.targets}
              disabled={card.pending}
              onMove={(to) => {
                props.onMove(card, to);
              }}
            />
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

interface LaneProps {
  readonly boardId: string;
  readonly column: BoardColumnProps;
  readonly state: LaneState | null;
  readonly over: boolean;
  readonly reason: string | undefined;
  readonly children: ReactNode;
}

function Lane({ boardId, column, state, over, reason, children }: LaneProps): ReactNode {
  const headingId = `${boardId}-lane-${column.value.replaceAll(/[^A-Za-z0-9_-]/g, '_')}`;
  return (
    <div
      className="eachform-board__lane"
      data-board-lane={column.value}
      {...(state === null ? {} : { 'data-drop': state })}
      {...(over ? { 'data-over': '' } : {})}
    >
      <div className="eachform-board__lane-head">
        <p id={headingId} className="eachform-board__lane-title" dir="auto">
          {column.label}
          <span className="eachform-board__sr">, {BOARD_TEXT.cards(column.count)}</span>
        </p>
        <span className="eachform-board__count" aria-hidden="true">
          {column.count}
        </span>
      </div>
      {state === 'valid' ? (
        <p className="eachform-board__hint" aria-hidden="true" dir="auto">
          {BOARD_TEXT.dropHere(column.label)}
        </p>
      ) : state === 'invalid' && reason !== undefined ? (
        <p className="eachform-board__hint" aria-hidden="true" dir="auto">
          {reason}
        </p>
      ) : null}
      {column.cards.length === 0 ? (
        <p className="eachform-board__empty">{BOARD_TEXT.empty}</p>
      ) : (
        <ol className="eachform-board__cards" aria-labelledby={headingId}>
          {children}
        </ol>
      )}
      {column.hidden > 0 || column.expanded ? (
        <button
          type="button"
          className="eachform-board__more"
          aria-expanded={column.expanded}
          onClick={column.onToggle}
        >
          {column.expanded ? BOARD_TEXT.showFewer : BOARD_TEXT.showMore(column.hidden)}
        </button>
      ) : null}
    </div>
  );
}

export function DefaultBoard(props: BoardProps): ReactNode {
  const { id, columns, movable, readOnly, onMove, status, truncated } = props;
  const boardRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [picked, setPicked] = useState<{ readonly card: string; readonly over: string } | null>(
    null,
  );
  const [announcement, setAnnouncement] = useState('');
  /** The card whose grip gets focus back after its move re-renders it in another lane. */
  const focusAfter = useRef<string | null>(null);
  const cards = new Map(columns.flatMap((column) => column.cards.map((card) => [card.id, card])));
  const instructions = `${id}-instructions`;

  const move = (card: BoardCardProps, lane: string): void => {
    if (lane === card.column) return;
    const target = card.targets.find((item) => item.value === lane);
    if (!target?.allowed) {
      setAnnouncement(target?.reason ?? BOARD_TEXT.notAllowed);
      return;
    }
    focusAfter.current = card.domId;
    onMove(card.id, lane);
  };
  const { drag, start } = usePointerDrag(boardRef, scrollerRef, (card, lane) => {
    const found = cards.get(card);
    if (found) move(found, lane);
  });

  const pickedCard = picked === null ? undefined : cards.get(picked.card);
  const draggedCard = drag === null ? undefined : cards.get(drag.card);
  const moving: Moving | null = draggedCard
    ? { card: draggedCard, over: drag?.over ?? null, pointer: drag }
    : pickedCard && picked
      ? { card: pickedCard, over: picked.over, pointer: null }
      : null;

  // After a move the card re-mounts in its new lane (and again if it rolls back): give its grip
  // focus back when focus was lost with the old element, until the move settles.
  useEffect(() => {
    const domId = focusAfter.current;
    if (domId === null) return;
    const active = document.activeElement;
    if (active === null || active === document.body) {
      document.getElementById(`${domId}-grip`)?.focus();
    }
    if (status.state !== 'pending') focusAfter.current = null;
  });

  // The lane the keyboard is over stays in view on narrow screens.
  useEffect(() => {
    if (picked === null) return;
    const lane = boardRef.current?.querySelector<HTMLElement>(
      `[data-board-lane="${CSS.escape(picked.over)}"]`,
    );
    lane?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [picked]);

  const describeOver = (card: BoardCardProps, lane: string): string => {
    const label = columns.find((column) => column.value === lane)?.label ?? lane;
    if (lane === card.column) return BOARD_TEXT.overHome(label);
    const target = card.targets.find((item) => item.value === lane);
    return target?.allowed
      ? BOARD_TEXT.over(label)
      : BOARD_TEXT.overRefused(label, target?.reason ?? BOARD_TEXT.notAllowed);
  };
  const labelOf = (lane: string): string =>
    columns.find((column) => column.value === lane)?.label ?? lane;

  const onGripKey = (event: KeyboardEvent<HTMLButtonElement>, card: BoardCardProps): void => {
    const holding = picked?.card === card.id ? picked : null;
    const key = event.key;
    if (holding === null) {
      if (key === ' ' || key === 'Enter') {
        event.preventDefault();
        setPicked({ card: card.id, over: card.column });
        setAnnouncement(BOARD_TEXT.pickUp(card.title, labelOf(card.column)));
      }
      return;
    }
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      event.preventDefault();
      const index = columns.findIndex((column) => column.value === holding.over);
      const step = key === 'ArrowRight' ? 1 : -1;
      const next = columns[Math.min(columns.length - 1, Math.max(0, index + step))];
      if (next === undefined) return;
      setPicked({ card: card.id, over: next.value });
      setAnnouncement(describeOver(card, next.value));
    } else if (key === 'ArrowUp' || key === 'ArrowDown') {
      event.preventDefault();
    } else if (key === ' ' || key === 'Enter') {
      event.preventDefault();
      if (holding.over === card.column) {
        setPicked(null);
        setAnnouncement(BOARD_TEXT.cancelled(card.title, labelOf(card.column)));
        return;
      }
      const target = card.targets.find((item) => item.value === holding.over);
      if (!target?.allowed) {
        setAnnouncement(target?.reason ?? BOARD_TEXT.notAllowed);
        return;
      }
      setPicked(null);
      move(card, holding.over);
    } else if (key === 'Escape') {
      event.preventDefault();
      setPicked(null);
      setAnnouncement(BOARD_TEXT.cancelled(card.title, labelOf(card.column)));
    }
  };
  const onGripBlur = (): void => {
    // A move re-mounts the card (and blurs its grip): only a pick-up still held is cancelled.
    if (picked === null) return;
    const card = cards.get(picked.card);
    setPicked(null);
    if (card) setAnnouncement(BOARD_TEXT.cancelled(card.title, labelOf(card.column)));
  };

  const pointer = moving?.pointer ?? null;
  return (
    <div
      ref={boardRef}
      className="eachform-board"
      {...(moving === null ? {} : { 'data-moving': '' })}
    >
      {readOnly === null ? null : <p className="eachform-board__note">{readOnly}</p>}
      <p id={instructions} className="eachform-board__sr">
        {BOARD_TEXT.instructions}
      </p>
      <div ref={scrollerRef} className="eachform-board__lanes">
        {columns.map((column) => {
          const state = laneState(moving, column.value);
          const reason = moving?.card.targets.find((t) => t.value === column.value)?.reason;
          return (
            <Lane
              key={column.value}
              boardId={id}
              column={column}
              state={state}
              over={moving !== null && moving.over === column.value && state !== 'home'}
              reason={reason}
            >
              {column.cards.map((card) => (
                <CardView
                  key={card.id}
                  card={card}
                  movable={movable}
                  picked={picked?.card === card.id}
                  dragging={drag?.card === card.id}
                  instructions={instructions}
                  onGripKey={onGripKey}
                  onGripBlur={onGripBlur}
                  onGripDown={start}
                  onMove={move}
                />
              ))}
            </Lane>
          );
        })}
      </div>
      {truncated === null ? null : <p className="eachform-board__note">{truncated}</p>}
      <output className="eachform-board__status" data-state={status.state}>
        {status.state === 'error' ? '' : status.message}
      </output>
      <p className="eachform-board__status" data-state="error" role="alert">
        {status.state === 'error' ? status.message : ''}
      </p>
      <p className="eachform-board__sr" aria-live="assertive">
        {announcement}
      </p>
      {pointer !== null && moving !== null ? (
        <div
          className="eachform-board__ghost"
          aria-hidden="true"
          style={{
            left: `${String(pointer.x - pointer.offsetX)}px`,
            top: `${String(pointer.y - pointer.offsetY)}px`,
            width: `${String(pointer.width)}px`,
          }}
        >
          <p className="eachform-board__title" dir="auto">
            {moving.card.title}
          </p>
        </div>
      ) : null}
    </div>
  );
}
