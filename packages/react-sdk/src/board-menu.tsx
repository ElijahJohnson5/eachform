'use client';

// The default board card's "Move to…" menu (ADR-0037): every other column, the ones the card
// cannot go to disabled with the reason in words. A menu button (WAI-ARIA APG): Enter, Space or
// Down opens it on the first item, Up on the last; arrows, Home and End move; Escape closes and
// returns focus; Tab or a click outside closes.

import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { BOARD_TEXT } from './board-model.ts';
import type { BoardTargetProps } from './board-props.ts';

export interface MoveMenuProps {
  /** Base for element ids. */
  readonly id: string;
  readonly title: string;
  readonly targets: readonly BoardTargetProps[];
  readonly disabled: boolean;
  readonly onMove: (to: string) => void;
}

export function MoveMenu({ id, title, targets, disabled, onMove }: MoveMenuProps): ReactNode {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLUListElement>(null);
  const itemId = (index: number): string => `${id}-item-${String(index)}`;

  useEffect(() => {
    if (!open) return undefined;
    document.getElementById(itemId(active))?.focus();
    const outside = (event: PointerEvent): void => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && (menu.current?.contains(target) || button.current?.contains(target))) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
    };
  });

  const show = (index: number): void => {
    setActive(index);
    setOpen(true);
  };
  const close = (refocus: boolean): void => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };
  const choose = (target: BoardTargetProps): void => {
    if (!target.allowed) return;
    close(true);
    onMove(target.value);
  };

  const onButtonKey = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      show(0);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      show(targets.length - 1);
    }
  };
  const onMenuKey = (event: KeyboardEvent<HTMLUListElement>): void => {
    const last = targets.length - 1;
    const moves: Readonly<Record<string, number>> = {
      ArrowDown: active === last ? 0 : active + 1,
      ArrowUp: active === 0 ? last : active - 1,
      Home: 0,
      End: last,
    };
    const next = moves[event.key];
    if (next !== undefined) {
      event.preventDefault();
      setActive(next);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    } else if (event.key === 'Tab') {
      close(false);
    }
  };

  return (
    <div className="eachform-board__menu">
      <button
        ref={button}
        type="button"
        id={`${id}-button`}
        className="eachform-board__menu-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        aria-label={`Move “${title}” to…`}
        disabled={disabled}
        onClick={() => {
          if (open) close(false);
          else show(0);
        }}
        onKeyDown={onButtonKey}
      >
        {BOARD_TEXT.moveTo}
      </button>
      {open ? (
        <ul
          ref={menu}
          id={`${id}-menu`}
          role="menu"
          aria-labelledby={`${id}-button`}
          className="eachform-board__menu-list"
          onKeyDown={onMenuKey}
        >
          {targets.map((target, index) => (
            <li key={target.value} role="none">
              <button
                type="button"
                role="menuitem"
                id={itemId(index)}
                tabIndex={index === active ? 0 : -1}
                aria-disabled={!target.allowed}
                aria-describedby={target.reason === undefined ? undefined : `${itemId(index)}-why`}
                className="eachform-board__menu-item"
                onClick={() => {
                  choose(target);
                }}
              >
                <span dir="auto">{target.label}</span>
                {target.reason === undefined ? null : (
                  <span id={`${itemId(index)}-why`} className="eachform-board__menu-why" dir="auto">
                    {target.reason}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
