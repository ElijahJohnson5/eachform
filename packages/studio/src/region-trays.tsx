'use client';

// Pieces of the region editor (ADR-0031): the trays under the map (hidden cards to show again,
// the customization's own lists to place) and the drop lines between the map's rows.

import type { DragEvent, ReactNode } from 'react';

import type { Cell } from './region-arrange.ts';
import { Icon } from './ui.tsx';
import type { IconName } from './ui.tsx';

export interface TrayItem {
  readonly key: string;
  readonly label: string;
  readonly cell: Cell;
  readonly action: {
    readonly text: string;
    readonly label?: string;
    readonly icon: IconName;
    readonly onClick: () => void;
  };
}

/** A tray of chips that can be dragged onto the map or placed with their button. */
export function RegionTray({
  title,
  note,
  own,
  items,
  busy,
  testId,
  onDragStart,
  onDragEnd,
}: {
  readonly title: string;
  readonly note?: string;
  /** The customization's own content: drawn in the draft marker. */
  readonly own: boolean;
  readonly items: readonly TrayItem[];
  readonly busy: boolean;
  readonly testId: string;
  readonly onDragStart: (event: DragEvent<HTMLElement>, key: string, cell: Cell) => void;
  readonly onDragEnd: () => void;
}): ReactNode {
  if (items.length === 0) return null;
  return (
    <div className="ef-region__tray" data-testid={testId}>
      <h4 className="ef-region__tray-title">{title}</h4>
      {note ? <p className="ef-region__tray-note">{note}</p> : null}
      <ul className="ef-region__chips">
        {items.map((item) => (
          <li
            key={item.key}
            className={`ef-region__chip${own ? ' ef-region__chip--own' : ''}`}
            draggable={!busy}
            onDragStart={(event) => onDragStart(event, item.key, item.cell)}
            onDragEnd={onDragEnd}
          >
            <span>{item.label}</span>
            <button
              type="button"
              className="ef-button ef-button--quiet"
              {...(item.action.label === undefined ? {} : { 'aria-label': item.action.label })}
              onClick={item.action.onClick}
            >
              <Icon name={item.action.icon} />
              {item.action.text}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface DropZone {
  readonly onDragOver: (event: DragEvent<HTMLElement>) => void;
  readonly onDragLeave: () => void;
  readonly onDrop: (event: DragEvent<HTMLElement>) => void;
}

/** Where a dragged card can go between rows: invisible until something is dragged. */
export function DropLine({
  active,
  visible,
  label,
  ...zone
}: DropZone & {
  readonly active: boolean;
  readonly visible: boolean;
  readonly label: string;
}): ReactNode {
  return (
    <div
      className={`ef-region__drop${visible ? ' ef-region__drop--visible' : ''}${active ? ' ef-region__drop--active' : ''}`}
      aria-hidden="true"
      {...zone}
    >
      {visible ? <span className="ef-region__drop-label">{label}</span> : null}
    </div>
  );
}
