'use client';

// Pointer dragging for the default board (ADR-0038): press a card's grip and move past a few
// pixels to pick it up; the lane under the pointer is the drop target; release over a lane the
// card may go to and it moves, anywhere else and nothing happens. Escape cancels. The board
// scrolls sideways when the pointer nears its edge (narrow screens show a lane or two at once).
// Only the grip has `touch-action: none`, so the rest of a card still scrolls the page on touch.

import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, RefObject } from 'react';

/** A card being dragged with a pointer. */
export interface PointerDrag {
  readonly card: string;
  /** The lane under the pointer, if any. */
  readonly over: string | null;
  /** Pointer position, viewport pixels (for the floating card). */
  readonly x: number;
  readonly y: number;
  /** Where the pointer holds the card, relative to its top-left corner. */
  readonly offsetX: number;
  readonly offsetY: number;
  readonly width: number;
}

const THRESHOLD = 5;
const EDGE = 48;
const SPEED = 14;

/** The value of the lane (an element with `data-board-lane`) at `x`, `y` in `board`. */
function laneAt(board: HTMLElement, x: number, y: number): string | null {
  const area = board.getBoundingClientRect();
  if (y < area.top - 24 || y > area.bottom + 24) return null;
  for (const lane of board.querySelectorAll<HTMLElement>('[data-board-lane]')) {
    const rect = lane.getBoundingClientRect();
    if (x >= rect.left && x <= rect.right) return lane.dataset['boardLane'] ?? null;
  }
  return null;
}

/**
 * Pointer drag state for a board whose lanes carry `data-board-lane` inside `board`, scrolling
 * `scroller` near its edges. `onDrop` gets the card and the lane it was released over.
 */
export function usePointerDrag(
  board: RefObject<HTMLElement | null>,
  scroller: RefObject<HTMLElement | null>,
  onDrop: (card: string, lane: string) => void,
): {
  readonly drag: PointerDrag | null;
  readonly start: (event: ReactPointerEvent<HTMLElement>, card: string) => void;
} {
  const [drag, setDrag] = useState<PointerDrag | null>(null);
  const latest = useRef<PointerDrag | null>(null);
  const dropRef = useRef(onDrop);
  useEffect(() => {
    dropRef.current = onDrop;
  });
  const frame = useRef(0);
  /** Set by Escape: the rest of this press drags nothing. */
  const cancelled = useRef(false);

  // Escape cancels a pointer drag; auto-scroll runs while dragging near an edge.
  const active = drag !== null;
  useEffect(() => {
    if (!active) return undefined;
    const cancel = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      cancelled.current = true;
      latest.current = null;
      setDrag(null);
    };
    window.addEventListener('keydown', cancel);
    const scroll = (): void => {
      const area = scroller.current;
      const now = latest.current;
      if (area && now) {
        const rect = area.getBoundingClientRect();
        if (now.x < rect.left + EDGE) area.scrollLeft -= SPEED;
        else if (now.x > rect.right - EDGE) area.scrollLeft += SPEED;
      }
      frame.current = requestAnimationFrame(scroll);
    };
    frame.current = requestAnimationFrame(scroll);
    return () => {
      window.removeEventListener('keydown', cancel);
      cancelAnimationFrame(frame.current);
    };
  }, [active, scroller]);

  const start = (event: ReactPointerEvent<HTMLElement>, card: string): void => {
    if (event.button !== 0 || !event.isPrimary) return;
    const handle = event.currentTarget;
    const cardElement = handle.closest<HTMLElement>('[data-board-card]') ?? handle;
    const rect = cardElement.getBoundingClientRect();
    const startX = event.clientX;
    const startY = event.clientY;
    let started = false;
    cancelled.current = false;
    handle.setPointerCapture(event.pointerId);

    const move = (moved: PointerEvent): void => {
      if (cancelled.current) return;
      if (!started) {
        if (Math.hypot(moved.clientX - startX, moved.clientY - startY) < THRESHOLD) return;
        started = true;
      }
      const area = board.current;
      const next: PointerDrag = {
        card,
        over: area ? laneAt(area, moved.clientX, moved.clientY) : null,
        x: moved.clientX,
        y: moved.clientY,
        offsetX: startX - rect.left,
        offsetY: startY - rect.top,
        width: rect.width,
      };
      latest.current = next;
      setDrag(next);
    };
    const end = (ended: PointerEvent): void => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
      if (handle.hasPointerCapture(ended.pointerId)) handle.releasePointerCapture(ended.pointerId);
      const last = latest.current;
      latest.current = null;
      setDrag(null);
      if (started && last !== null && ended.type === 'pointerup' && last.over !== null) {
        dropRef.current(card, last.over);
      }
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  };

  return { drag, start };
}
