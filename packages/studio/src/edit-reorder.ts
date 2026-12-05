'use client';

// Reordering a list in edit mode by dragging or with the keyboard: pick up with Space or Enter,
// move with the arrow keys, drop with Space or Enter, Escape puts it back. Screen readers hear
// each step. `commit` gets the new order of keys once, when it differs.

import { useState } from 'react';
import type { DragEvent, KeyboardEvent } from 'react';

import { moved } from './edit-ops.ts';

export interface Reorder {
  /** The keys in the order to show now (a picked-up item where it is being moved). */
  readonly order: readonly string[];
  /** The key picked up with the keyboard, if any. */
  readonly lifted: string | null;
  /** The key being dragged, if any. */
  readonly dragged: string | null;
  /** The id of item `key`'s handle (focus follows it while moving). */
  readonly handleId: (key: string) => string;
  readonly onHandleKey: (event: KeyboardEvent<HTMLButtonElement>, key: string) => void;
  readonly onHandleBlur: (key: string) => void;
  /** Props for the item `key` at `index` that make it draggable and a drop target. */
  readonly dragProps: (
    key: string,
    index: number,
  ) => {
    readonly draggable: boolean;
    readonly onDragStart: (event: DragEvent<HTMLElement>) => void;
    readonly onDragEnd: () => void;
    readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
    readonly onDrop: (event: DragEvent<HTMLElement>) => void;
  };
}

export function useReorder({
  keys,
  labelOf,
  busy,
  idPrefix,
  commit,
  announce,
}: {
  readonly keys: readonly string[];
  readonly labelOf: (key: string) => string;
  readonly busy: boolean;
  /** Unique per list (e.g. from `useId`). */
  readonly idPrefix: string;
  readonly commit: (order: readonly string[]) => void;
  readonly announce: (text: string) => void;
}): Reorder {
  const [grabbed, setGrabbed] = useState<{ readonly key: string; readonly order: string[] } | null>(
    null,
  );
  const [dragged, setDragged] = useState<string | null>(null);
  const handleId = (key: string) => `${idPrefix}-handle-${key}`;
  const changed = (next: readonly string[]) => {
    if (next.join('\n') !== keys.join('\n')) commit(next);
  };

  const onHandleKey = (event: KeyboardEvent<HTMLButtonElement>, key: string) => {
    if (busy) return;
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (!grabbed) {
        setGrabbed({ key, order: [...keys] });
        announce(
          `Picked up ${labelOf(key)}. Use the up and down arrow keys to move it, Space to drop it, Escape to cancel.`,
        );
        return;
      }
      const position = grabbed.order.indexOf(grabbed.key) + 1;
      announce(
        `Dropped ${labelOf(grabbed.key)} at position ${position} of ${grabbed.order.length}.`,
      );
      setGrabbed(null);
      changed(grabbed.order);
      return;
    }
    if (!grabbed) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setGrabbed(null);
      announce(`${labelOf(grabbed.key)} stays where it was.`);
      return;
    }
    const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const from = grabbed.order.indexOf(grabbed.key);
    const to = Math.max(0, Math.min(grabbed.order.length - 1, from + step));
    if (to === from) return;
    setGrabbed({ key: grabbed.key, order: moved(grabbed.order, from, to) });
    announce(`${labelOf(grabbed.key)}: position ${to + 1} of ${grabbed.order.length}.`);
    // Keep focus on the moved handle.
    requestAnimationFrame(() => document.getElementById(handleId(grabbed.key))?.focus());
  };

  return {
    order: grabbed?.order ?? keys,
    lifted: grabbed?.key ?? null,
    dragged,
    handleId,
    onHandleKey,
    onHandleBlur: (key) => {
      if (grabbed?.key === key) setGrabbed(null);
    },
    dragProps: (key, index) => ({
      draggable: !busy && grabbed === null,
      onDragStart: (event) => {
        setDragged(key);
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', key);
      },
      onDragEnd: () => setDragged(null),
      onDragOver: (event) => {
        if (dragged !== null) event.preventDefault();
      },
      onDrop: (event) => {
        event.preventDefault();
        if (dragged === null || dragged === key) return;
        const from = keys.indexOf(dragged);
        setDragged(null);
        changed(moved(keys, from, index));
      },
    }),
  };
}
