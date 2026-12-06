'use client';

// The region editor (ADR-0031): a map of one region of a host screen (the job page's main column)
// where the admin arranges its cards. Drag a card, or pick it up with Space or Enter and move it
// with the arrow keys; hide a card and bring it back; put the feature's own list beside a card;
// up to three cards side by side. The page behind Studio previews the arrangement in place as it
// changes; Save layout makes it the draft (one `replaceRegion` batch), like any other edit.

import { useDraftShown } from '@eachform/react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent, ReactNode } from 'react';

import type { Batch } from './edit-ops.ts';
import { EditRefusal, useEditRefusal } from './edit-refusal.tsx';
import type { EditRefusalText } from './edit-refusal.tsx';
import {
  MAX_CELLS,
  arrangementOf,
  beside,
  cellKey,
  find,
  hiddenBlocks,
  joinAbove,
  moveSideways,
  moveVertically,
  ownRow,
  placePanel,
  previewTree,
  remove,
  sameArrangement,
  saveBatch,
  show,
  toRow,
  unplacedPanels,
  usualArrangement,
} from './region-arrange.ts';
import type { Arrangement, Cell } from './region-arrange.ts';
import { useRegionInPlace } from './region-in-place.ts';
import { DropLine, RegionTray } from './region-trays.tsx';
import { useStudioSession } from './session.tsx';
import { drawerStore, useDrawerState } from './store.ts';
import type { AuthoringView, RegionOutline } from './types.ts';
import { Icon } from './ui.tsx';

export interface RegionEditorProps {
  readonly region: RegionOutline;
  readonly view: AuthoringView;
  readonly busy: boolean;
  /** Saves a batch as the draft (resolves `true` once saved). */
  readonly onSave: (batch: Batch) => Promise<boolean> | void;
  /** The conversation's last refused edit: shown beside the layout when it was this save. */
  readonly refusal?: EditRefusalText | null;
  /** Loads the latest draft (offered when the draft changed in another window). */
  readonly onReload?: () => void;
}

/** What is being dragged: a card on the map, a hidden card, or a list to place. */
type Dragged = { readonly key: string; readonly cell: Cell } | null;

const lowerFirst = (text: string): string =>
  /^[A-Z][a-z]/.test(text) ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;

export function RegionEditor({
  region,
  view,
  busy,
  onSave,
  refusal = null,
  onReload,
}: RegionEditorProps): ReactNode {
  const session = useStudioSession();
  // A refused save shows beside the layout, which keeps the admin's arrangement to fix.
  const own = useEditRefusal(refusal, view.draft?.version ?? null);
  const drawer = useDrawerState();
  const shownInPlace = useDraftShown();
  const uid = useId();
  const saved = useMemo(() => arrangementOf(region), [region]);
  const [arrangement, setArrangement] = useState<Arrangement>(saved);
  const [selected, setSelected] = useState<string | null>(null);
  const [lifted, setLifted] = useState<{ key: string; before: Arrangement } | null>(null);
  const [dragged, setDragged] = useState<Dragged>(null);
  const [message, setMessage] = useState('');
  const savedKey = JSON.stringify(saved.rows);
  const lastSaved = useRef(savedKey);
  // A new draft (saved here, from the chat or by Undo) replaces the arrangement on screen.
  useEffect(() => {
    if (lastSaved.current === savedKey) return;
    lastSaved.current = savedKey;
    setArrangement(saved);
  }, [savedKey, saved]);

  const labelOf = (cell: Cell): string =>
    cell.kind === 'block'
      ? (region.blocks.find((b) => b.block === cell.block)?.label ?? cell.block)
      : (region.panels.find((p) => p.id === cell.id)?.title ?? 'Your list');
  const labelOfKey = (key: string): string => {
    const cell = arrangement.rows.flat().find((c) => cellKey(c) === key);
    return cell ? labelOf(cell) : key;
  };
  const dirty = !sameArrangement(arrangement, saved);
  const usual = sameArrangement(arrangement, usualArrangement(region));
  const hidden = hiddenBlocks(region, arrangement);
  const panels = unplacedPanels(region, arrangement);
  const regionName = lowerFirst(region.label);

  /** Where a card sits, said plainly. */
  const whereIs = (next: Arrangement, key: string): string => {
    const at = find(next, key);
    if (!at) return '';
    const row = next.rows[at.row] ?? [];
    const others = row.filter((c) => cellKey(c) !== key).map(labelOf);
    const line = `row ${at.row + 1} of ${next.rows.length}`;
    return others.length > 0 ? `${line}, beside ${others.join(' and ')}` : line;
  };
  const apply = (next: Arrangement, said: string) => {
    if (next === arrangement) return;
    setArrangement(next);
    setMessage(said);
  };

  // In place: the page behind Studio shows this arrangement (drawer only).
  const savedTree = view.draft?.preview.regions?.find((r) => r.region === region.name)?.tree;
  const tree = useMemo(
    () => previewTree(region, arrangement, savedTree),
    [region, arrangement, savedTree],
  );
  useRegionInPlace(
    session.placement === 'drawer' && drawer.open
      ? {
          conversation: view.conversation.id,
          feature: view.conversation.feature,
          region: region.name,
          tree,
          dataKey: `${view.draft?.version ?? 'none'}`,
          mode: session.bootstrap.preview,
          source: view.draft ? { kind: 'draft' } : null,
          client: session.client,
          label: dirty
            ? 'Not saved yet'
            : view.draft
              ? `Draft ${view.draft.version}`
              : 'Usual layout',
        }
      : null,
  );

  const focusHandle = (key: string) =>
    requestAnimationFrame(() => document.getElementById(`${uid}-${key}`)?.focus());

  const onHandleKey = (event: KeyboardEvent<HTMLButtonElement>, key: string) => {
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (lifted?.key === key) {
        setLifted(null);
        setMessage(`${labelOfKey(key)} dropped: ${whereIs(arrangement, key)}.`);
      } else {
        setLifted({ key, before: arrangement });
        setMessage(
          `${labelOfKey(key)} picked up, ${whereIs(arrangement, key)}. Use the arrow keys to move it, Space to drop it, Escape to put it back.`,
        );
      }
      return;
    }
    if (lifted?.key !== key) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setArrangement(lifted.before);
      setLifted(null);
      setMessage(`${labelOfKey(key)} put back.`);
      return;
    }
    const moves: Record<string, (a: Arrangement) => Arrangement> = {
      ArrowUp: (a) => moveVertically(a, key, -1),
      ArrowDown: (a) => moveVertically(a, key, 1),
      ArrowLeft: (a) => moveSideways(a, key, -1),
      ArrowRight: (a) => moveSideways(a, key, 1),
    };
    const move = moves[event.key];
    if (!move) return;
    event.preventDefault();
    const next = move(arrangement);
    if (next === arrangement) return;
    apply(next, `${labelOfKey(key)}: ${whereIs(next, key)}.`);
    focusHandle(key);
  };

  // Dragging: onto a card puts it beside that card; onto the line between rows, in a row there.
  const [over, setOver] = useState<string | null>(null);
  const startDrag = (event: DragEvent<HTMLElement>, key: string, cell: Cell) => {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', labelOf(cell));
    setDragged({ key, cell });
  };
  const endDrag = () => {
    setDragged(null);
    setOver(null);
  };
  const dropOn = (target: { kind: 'cell'; key: string } | { kind: 'row'; row: number }) => {
    if (!dragged) return;
    const { key, cell } = dragged;
    const next =
      target.kind === 'cell'
        ? beside(arrangement, key, target.key, false, cell)
        : toRow(arrangement, key, target.row, cell);
    endDrag();
    apply(next, `${labelOf(cell)}: ${whereIs(next, key)}.`);
  };
  const dropZone = (id: string, onDrop: () => void) => ({
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!dragged) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (over !== id) setOver(id);
    },
    onDragLeave: () => {
      if (over === id) setOver(null);
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      event.preventDefault();
      onDrop();
    },
  });

  const selectedCell = selected
    ? arrangement.rows.flat().find((c) => cellKey(c) === selected)
    : undefined;
  const selectedAt = selected ? find(arrangement, selected) : null;
  const rowAbove =
    selectedAt && selectedAt.row > 0 ? arrangement.rows[selectedAt.row - 1] : undefined;
  const canJoin = rowAbove !== undefined && rowAbove.length < MAX_CELLS;
  const canSplit = selectedAt !== null && (arrangement.rows[selectedAt.row]?.length ?? 0) > 1;
  const lastCard = arrangement.rows.flat().length <= 1;

  const save = async () => {
    const batch = saveBatch(region, arrangement, region.layout !== null);
    if (await own.run(() => onSave(batch)))
      setMessage(`Saved. ${region.label} has this layout in the draft.`);
  };

  return (
    <section
      className="ef-pane ef-region"
      aria-labelledby={`${uid}-title`}
      data-testid="region-editor"
    >
      <div className="ef-pane__head">
        <h3 id={`${uid}-title`} className="ef-pane__title" data-screen-heading tabIndex={-1}>
          Rearrange {regionName}
        </h3>
        <p className="ef-pane__note">
          Drag a card, or pick it up with Space and move it with the arrow keys. Up to three fit
          side by side; on a phone they stack.
        </p>
      </div>

      {session.placement === 'drawer' && shownInPlace ? (
        <div className="ef-inplace" data-testid="region-in-place">
          <p className="ef-inplace__text">
            The page behind Studio shows this layout as you change it, only to you.
          </p>
          <button type="button" className="ef-button" onClick={drawerStore.peek}>
            <Icon name="eye" />
            See it on the page
          </button>
        </div>
      ) : null}

      <p id={`${uid}-hint`} className="ef-visually-hidden">
        Press Space or Enter on a card’s handle to pick it up, then the arrow keys: up and down
        between rows, left and right within a row.
      </p>
      <div className="ef-region__map" role="group" aria-label={`Layout of ${regionName}`}>
        <DropLine
          active={over === 'row-0'}
          visible={dragged !== null}
          label="Put it first"
          {...dropZone('row-0', () => dropOn({ kind: 'row', row: 0 }))}
        />
        {arrangement.rows.map((cells, row) => (
          <div key={cells.map(cellKey).join('|')} className="ef-region__row-wrap">
            <ul
              className="ef-region__row"
              data-cells={cells.length}
              aria-label={`Row ${row + 1}${cells.length > 1 ? `, ${cells.length} side by side` : ''}`}
            >
              {cells.map((cell) => {
                const key = cellKey(cell);
                const label = labelOf(cell);
                const isLifted = lifted?.key === key;
                return (
                  <li
                    key={key}
                    className={`ef-region__card${cell.kind === 'view' ? ' ef-region__card--own' : ''}${isLifted ? ' ef-region__card--lifted' : ''}${selected === key ? ' ef-region__card--selected' : ''}${over === key ? ' ef-region__card--target' : ''}${dragged?.key === key ? ' ef-region__card--dragging' : ''}`}
                    data-testid="region-card"
                    data-card={key}
                    draggable={!busy}
                    onDragStart={(event) => startDrag(event, key, cell)}
                    onDragEnd={endDrag}
                    {...(cells.length < MAX_CELLS || cells.some((c) => cellKey(c) === dragged?.key)
                      ? dropZone(key, () => dropOn({ kind: 'cell', key }))
                      : {})}
                  >
                    <button
                      type="button"
                      id={`${uid}-${key}`}
                      className="ef-region__handle"
                      aria-label={`Move ${label}, ${whereIs(arrangement, key)}`}
                      aria-describedby={`${uid}-hint`}
                      aria-pressed={isLifted}
                      onKeyDown={(event) => onHandleKey(event, key)}
                      onBlur={() => {
                        if (lifted?.key === key) setLifted(null);
                      }}
                    >
                      <Icon name="grip" />
                    </button>
                    <button
                      type="button"
                      className="ef-region__label"
                      aria-pressed={selected === key}
                      onClick={() => setSelected(selected === key ? null : key)}
                    >
                      <span className="ef-region__name" title={label}>
                        {label}
                      </span>
                      {cell.kind === 'view' ? (
                        <span className="ef-region__kind">Your list</span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="ef-icon-button ef-region__hide"
                      aria-label={
                        cell.kind === 'block' ? `Hide ${label}` : `Take ${label} off the page`
                      }
                      disabled={lastCard}
                      onClick={() => {
                        if (selected === key) setSelected(null);
                        apply(
                          remove(arrangement, key),
                          cell.kind === 'block'
                            ? `${label} hidden.`
                            : `${label} taken off the page.`,
                        );
                      }}
                    >
                      <Icon name={cell.kind === 'block' ? 'eyeOff' : 'close'} />
                    </button>
                  </li>
                );
              })}
            </ul>
            <DropLine
              active={over === `row-${row + 1}`}
              visible={dragged !== null}
              label={row === arrangement.rows.length - 1 ? 'Put it last' : 'Put it in a row here'}
              {...dropZone(`row-${row + 1}`, () => dropOn({ kind: 'row', row: row + 1 }))}
            />
          </div>
        ))}
      </div>

      {selectedCell && selected ? (
        <div
          className="ef-region__actions"
          role="group"
          aria-label={`Arrange ${labelOf(selectedCell)}`}
        >
          <span className="ef-region__actions-name">{labelOf(selectedCell)}</span>
          <button
            type="button"
            className="ef-button ef-button--quiet"
            disabled={!canJoin}
            onClick={() => {
              const next = joinAbove(arrangement, selected);
              apply(next, `${labelOf(selectedCell)}: ${whereIs(next, selected)}.`);
            }}
          >
            Beside the card above
          </button>
          <button
            type="button"
            className="ef-button ef-button--quiet"
            disabled={!canSplit}
            onClick={() => {
              const next = ownRow(arrangement, selected);
              apply(next, `${labelOf(selectedCell)}: ${whereIs(next, selected)}.`);
            }}
          >
            Own row
          </button>
        </div>
      ) : null}

      <EditRefusal
        refusal={dirty ? own.refusal : null}
        testId="region-refused"
        onReload={onReload}
      />

      <RegionTray
        title="Hidden"
        note="Hiding a card only changes this page’s layout; it isn’t a permission."
        own={false}
        busy={busy}
        testId="region-hidden"
        onDragStart={startDrag}
        onDragEnd={endDrag}
        items={hidden.map((block) => {
          const label = region.blocks.find((b) => b.block === block)?.label ?? block;
          const cell: Cell = { kind: 'block', block };
          return {
            key: cellKey(cell),
            label,
            cell,
            action: {
              text: 'Show',
              label: `Show ${label}`,
              icon: 'eye',
              onClick: () => apply(show(arrangement, block), `${label} shown, last.`),
            },
          };
        })}
      />
      <RegionTray
        title="Your lists"
        own
        busy={busy}
        testId="region-panels"
        onDragStart={startDrag}
        onDragEnd={endDrag}
        items={panels.map((panel) => {
          const cell: Cell = { kind: 'view', id: panel.id };
          const target = selectedCell?.kind === 'block' && selected ? selected : null;
          const targetAt = target ? find(arrangement, target) : null;
          const room = targetAt ? (arrangement.rows[targetAt.row]?.length ?? 0) < MAX_CELLS : false;
          return {
            key: cellKey(cell),
            label: panel.title,
            cell,
            action: {
              text: room && selectedCell ? `Beside ${labelOf(selectedCell)}` : 'Add',
              icon: 'plus',
              onClick: () => {
                const next = placePanel(arrangement, panel.id, room ? target : null);
                apply(next, `${panel.title}: ${whereIs(next, cellKey(cell))}.`);
              },
            },
          };
        })}
      />

      <div className="ef-region__footer">
        <button
          type="button"
          className="ef-button ef-button--primary"
          disabled={busy || !dirty}
          data-testid="region-save"
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : 'Save layout'}
        </button>
        {dirty ? (
          <button
            type="button"
            className="ef-button ef-button--quiet"
            disabled={busy}
            onClick={() => apply(saved, 'Back to the saved layout.')}
          >
            Discard changes
          </button>
        ) : null}
        {!usual ? (
          <button
            type="button"
            className="ef-button ef-button--quiet"
            disabled={busy}
            onClick={() =>
              apply(usualArrangement(region), `Back to the usual layout of ${regionName}.`)
            }
          >
            Usual layout
          </button>
        ) : null}
        <p className="ef-region__state" data-testid="region-state">
          {dirty
            ? 'Not saved yet'
            : view.draft
              ? `Saved in draft ${view.draft.version}`
              : 'The usual layout'}
        </p>
      </div>
      <p className="ef-visually-hidden" aria-live="polite" data-testid="region-announce">
        {message}
      </p>
    </section>
  );
}
