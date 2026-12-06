// Props of the `Board` host component (ADR-0038). The SDK owns what a board shows and what a move
// does (the optimistic placement, the submit, the rollback and its message); the component owns
// how cards look and how a person moves one: by pointer, by keyboard or from a menu. Every string
// is untrusted plain text.

import type { ReactNode } from 'react';

import type { KeyValueItemProps, SubmitState } from './component-props.ts';

/** A column a card could go to: `allowed`, or not with the `reason` to show. */
export interface BoardTargetProps {
  readonly value: string;
  /** Plain text: the column's label. */
  readonly label: string;
  readonly allowed: boolean;
  /** Plain text, set when `allowed` is false, e.g. "Cards in Resolved can’t move to Open." */
  readonly reason?: string;
}

export interface BoardCardProps {
  /** The record id (stable across moves). */
  readonly id: string;
  /** A DOM-id-safe id, unique on the page, stable across moves: base for element ids. */
  readonly domId: string;
  /** Plain text; never empty (a card without one says so). */
  readonly title: string;
  /** Up to four labelled values, formatted like key-value rows. */
  readonly fields: readonly KeyValueItemProps[];
  /** The card's links to other pages, already rendered through `Link`; `null` without any. */
  readonly links: ReactNode;
  /** The column value it shows in (where it is going while `pending`). */
  readonly column: string;
  /** Every other column, in board order, allowed or with the reason it is not. */
  readonly targets: readonly BoardTargetProps[];
  /** Its move is waiting for the server: show it in place, but offer no other move. */
  readonly pending: boolean;
}

export interface BoardColumnProps {
  readonly value: string;
  /** Plain text. */
  readonly label: string;
  /** Every card in the column, shown or folded. */
  readonly count: number;
  readonly cards: readonly BoardCardProps[];
  /** Cards folded past the column's limit (0 when expanded or under it). */
  readonly hidden: number;
  readonly expanded: boolean;
  /** Shows every card of the column, or folds it again. */
  readonly onToggle: () => void;
}

export interface BoardProps {
  /** A DOM-id-safe id for the board (from its tree id), unique on the page. */
  readonly id: string;
  readonly columns: readonly BoardColumnProps[];
  /** Cards can move at all (the board declares moves, the actor may make them, here). */
  readonly movable: boolean;
  /** Plain text when the board has moves this actor cannot make, else `null`. */
  readonly readOnly: string | null;
  /**
   * Moves a card to a column. Call it only for an allowed target; the SDK shows the card there
   * at once, submits, and puts it back with `status` explaining why if the host refuses.
   */
  readonly onMove: (card: string, to: string) => void;
  /** The last move's state and message (`pending` "Moving…", `success`, `error`). */
  readonly status: { readonly state: SubmitState; readonly message: string };
  /** Plain text when the query listed only its first records, else `null`. */
  readonly truncated: string | null;
}
