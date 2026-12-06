'use client';

// Rows of the menu editor (ADR-0041): a link the organization may arrange (a handle to move it,
// its name to rename in place, Group and Hide), a group of links (its name, Ungroup, its links
// under it), an entry the app keeps in place (locked, with why), and the drop lines between.

import type { DragEvent, KeyboardEvent, ReactNode } from 'react';

import { InlineName } from './edit-inline.tsx';
import { MENU_LIMITS } from './menu-arrange.ts';
import type { MenuChoice } from './menu-arrange.ts';
import { Icon } from './ui.tsx';

/** Drag handlers for a row or a drop line, or none. */
export type DropZone = {
  readonly onDragOver?: (event: DragEvent<HTMLElement>) => void;
  readonly onDragLeave?: () => void;
  readonly onDrop?: (event: DragEvent<HTMLElement>) => void;
};

/** A handle that picks a row up with Space or Enter; the arrow keys move it. */
export function Handle({
  id,
  label,
  hint,
  lifted,
  onKey,
  onBlur,
}: {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly lifted: boolean;
  readonly onKey: (event: KeyboardEvent<HTMLButtonElement>) => void;
  readonly onBlur: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      id={id}
      className="ef-menu__handle"
      aria-label={label}
      aria-describedby={hint}
      aria-pressed={lifted}
      onKeyDown={onKey}
      onBlur={onBlur}
    >
      <Icon name="grip" />
    </button>
  );
}

/** An entry the app keeps in place: shown where it stays, with why. */
export function LockedRow({
  choice,
  provider,
}: {
  readonly choice: MenuChoice;
  readonly provider: string;
}): ReactNode {
  return (
    <li
      className="ef-menu__row ef-menu__row--locked"
      data-testid="menu-locked"
      data-link={choice.key}
    >
      <span className="ef-menu__lock" aria-hidden="true">
        <Icon name="lock" />
      </span>
      <span className="ef-menu__text">
        <span className="ef-menu__name">{choice.label}</span>
        <span className="ef-menu__note">{provider} keeps this one in place</span>
      </span>
    </li>
  );
}

export interface LinkRowProps {
  readonly id: string;
  readonly choice: MenuChoice;
  /** The name it shows (the organization's, else its own). */
  readonly label: string;
  readonly where: string;
  readonly hint: string;
  readonly lifted: boolean;
  readonly dragging: boolean;
  readonly target: boolean;
  readonly busy: boolean;
  /** Whether it can go in a new group (fewer than the most groups). */
  readonly canGroup: boolean;
  readonly inGroup: boolean;
  readonly zone: DropZone;
  readonly onKey: (event: KeyboardEvent<HTMLButtonElement>) => void;
  readonly onBlur: () => void;
  readonly onDragStart: (event: DragEvent<HTMLElement>) => void;
  readonly onDragEnd: () => void;
  readonly onRename: (name: string) => void;
  readonly onGroup: () => void;
  readonly onHide: () => void;
}

/** A link the organization may arrange. */
export function LinkRow(props: LinkRowProps): ReactNode {
  const { choice, label } = props;
  const own = choice.key.startsWith('page:');
  return (
    <li
      className={`ef-menu__row${own ? ' ef-menu__row--own' : ''}${props.lifted ? ' ef-menu__row--lifted' : ''}${props.dragging ? ' ef-menu__row--dragging' : ''}${props.target ? ' ef-menu__row--target' : ''}`}
      data-testid="menu-link"
      data-link={choice.key}
      draggable={!props.busy}
      onDragStart={props.onDragStart}
      onDragEnd={props.onDragEnd}
      {...props.zone}
    >
      <Handle
        id={props.id}
        label={`Move ${label}, ${props.where}`}
        hint={props.hint}
        lifted={props.lifted}
        onKey={props.onKey}
        onBlur={props.onBlur}
      />
      <span className="ef-menu__text">
        <InlineName
          value={label}
          what={label}
          disabled={props.busy}
          maxLength={MENU_LIMITS.label}
          className="ef-menu__rename"
          onRename={props.onRename}
        />
        <span className="ef-menu__note">
          {label !== choice.label ? `Was ${choice.label}` : own ? 'Your page' : null}
        </span>
      </span>
      {props.inGroup ? null : (
        <button
          type="button"
          className="ef-button ef-button--quiet ef-menu__group"
          disabled={props.busy || !props.canGroup}
          title={props.canGroup ? undefined : `The menu has room for ${MENU_LIMITS.groups} groups`}
          onClick={props.onGroup}
        >
          Group
        </button>
      )}
      <button
        type="button"
        className="ef-icon-button ef-menu__hide"
        aria-label={`Hide ${label} from the menu`}
        disabled={props.busy}
        onClick={props.onHide}
      >
        <Icon name="eyeOff" />
      </button>
    </li>
  );
}

/** A line between rows a dragged link or group can be dropped on. */
export function MenuDropLine({
  active,
  visible,
  label,
  ...zone
}: {
  readonly active: boolean;
  readonly visible: boolean;
  readonly label: string;
} & DropZone): ReactNode {
  return (
    <li
      className={`ef-menu__drop${visible ? ' ef-menu__drop--visible' : ''}${active ? ' ef-menu__drop--active' : ''}`}
      aria-hidden="true"
      {...zone}
    >
      {visible ? <span className="ef-menu__drop-label">{label}</span> : null}
    </li>
  );
}
