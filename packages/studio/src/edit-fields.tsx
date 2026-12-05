'use client';

// One view's fields in edit mode: rename in place, reorder by dragging or with the keyboard
// (pick up with Space or Enter, move with the arrow keys, drop with Space or Enter, Escape puts it
// back), hide, show again, and "+ Field". Each gesture is one operation batch.

import { useId, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { AddChoiceForm } from './add-choice-form.tsx';
import { AddFieldForm } from './add-field-form.tsx';
import { InlineName } from './edit-inline.tsx';
import { addChoice, addField, hide, moved, renameField, reorder, show } from './edit-ops.ts';
import type { Batch } from './edit-ops.ts';
import { ListOrderPicker } from './list-order.tsx';
import type { DraftOutline, OutlineField, OutlinePage, OutlineView } from './types.ts';
import { Icon } from './ui.tsx';

const VIEW_WORDS: Readonly<Record<string, string>> = {
  list: 'List',
  detail: 'Details',
  edit: 'Edit form',
  create: 'New-record form',
  action: 'Form',
};

/** How a view is named in edit mode: its title, or what kind of view it is. */
export function viewName(view: OutlineView): string {
  const kind = VIEW_WORDS[view.kind] ?? 'View';
  return view.title ? `${kind}: ${view.title}` : kind;
}

export function ViewFields({
  page,
  view,
  kinds = {},
  busy,
  onEdit,
  announce,
}: {
  readonly page: OutlinePage;
  readonly view: OutlineView;
  /** The field types and references the host supports, for "+ Field". */
  readonly kinds?: Pick<DraftOutline, 'fieldTypes' | 'references'>;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
  /** Says something to screen readers (politely). */
  readonly announce: (text: string) => void;
}): ReactNode {
  const hintId = useId();
  const [adding, setAdding] = useState(false);
  /** The choice field a new choice is being written for. */
  const [choosing, setChoosing] = useState<string | null>(null);
  /** A field picked up with the keyboard, and where it is now. */
  const [grabbed, setGrabbed] = useState<{ readonly key: string; readonly order: string[] } | null>(
    null,
  );
  const [dragged, setDragged] = useState<string | null>(null);
  const keys = view.fields.map((field) => field.key);
  const order = grabbed?.order ?? keys;
  const byKey = new Map(view.fields.map((field) => [field.key, field]));
  const labelOf = (key: string) => byKey.get(key)?.label ?? key;

  const commit = (next: readonly string[]) => {
    if (next.join('\n') !== keys.join('\n')) onEdit(reorder(page, view, next));
  };

  const onHandleKey = (event: KeyboardEvent<HTMLButtonElement>, field: OutlineField) => {
    if (busy) return;
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (!grabbed) {
        setGrabbed({ key: field.key, order: keys });
        announce(
          `Picked up ${field.label}. Use the up and down arrow keys to move it, Space to drop it, Escape to cancel.`,
        );
        return;
      }
      const position = grabbed.order.indexOf(grabbed.key) + 1;
      announce(
        `Dropped ${labelOf(grabbed.key)} at position ${position} of ${grabbed.order.length}.`,
      );
      setGrabbed(null);
      commit(grabbed.order);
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
    requestAnimationFrame(() =>
      document.getElementById(`${hintId}-handle-${grabbed.key}`)?.focus(),
    );
  };

  return (
    <section className="ef-edit-view" aria-label={viewName(view)}>
      <h5 className="ef-edit-view__name">{viewName(view)}</h5>
      <p id={hintId} className="ef-visually-hidden">
        To move a field, press Space or Enter on its handle, then the arrow keys.
      </p>
      {view.order ? <ListOrderPicker page={page} view={view} busy={busy} onEdit={onEdit} /> : null}
      {order.length === 0 ? <p className="ef-edit-view__empty">No fields shown.</p> : null}
      <ol className="ef-edit-fields">
        {order.map((key, index) => {
          const field = byKey.get(key);
          if (!field) return null;
          const lifted = grabbed?.key === key;
          return (
            <li
              key={key}
              className={`ef-edit-field${lifted ? ' ef-edit-field--lifted' : ''}${dragged === key ? ' ef-edit-field--dragging' : ''}`}
              data-testid="edit-field"
              draggable={!busy && grabbed === null}
              onDragStart={(event) => {
                setDragged(key);
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', key);
              }}
              onDragEnd={() => setDragged(null)}
              onDragOver={(event) => {
                if (dragged !== null) event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (dragged === null || dragged === key) return;
                const from = keys.indexOf(dragged);
                setDragged(null);
                commit(moved(keys, from, index));
              }}
            >
              <button
                type="button"
                id={`${hintId}-handle-${key}`}
                className="ef-edit-field__handle"
                aria-label={`Move ${field.label}, position ${index + 1} of ${order.length}`}
                aria-describedby={hintId}
                aria-pressed={lifted}
                aria-disabled={busy || undefined}
                onKeyDown={(event) => onHandleKey(event, field)}
                onBlur={() => {
                  if (lifted) setGrabbed(null);
                }}
              >
                <Icon name="grip" />
              </button>
              <InlineName
                value={field.label}
                what={`field “${field.label}”`}
                disabled={busy}
                onRename={(label) => onEdit(renameField(page, view, field, label))}
              />
              {field.choices ? (
                <button
                  type="button"
                  className="ef-edit-field__choice"
                  aria-label={`Add a choice to ${field.label}`}
                  title="Add a choice"
                  aria-expanded={choosing === key}
                  aria-disabled={busy || undefined}
                  onClick={() => {
                    if (!busy) setChoosing(choosing === key ? null : key);
                  }}
                >
                  <Icon name="plus" />
                  <span aria-hidden="true">Choice</span>
                </button>
              ) : null}
              <button
                type="button"
                className="ef-icon-button ef-edit-field__hide"
                aria-label={`Hide ${field.label}`}
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (!busy) onEdit(hide(page, view, field));
                }}
              >
                <Icon name="eyeOff" />
              </button>
            </li>
          );
        })}
      </ol>
      {choosing !== null && byKey.get(choosing)?.choices ? (
        <AddChoiceForm
          field={byKey.get(choosing)?.label ?? ''}
          choices={byKey.get(choosing)?.choices ?? []}
          disabled={busy}
          onCancel={() => setChoosing(null)}
          onAdd={(label) => {
            const field = byKey.get(choosing);
            const batch = field ? addChoice(view, field, label) : null;
            if (batch) onEdit(batch);
            setChoosing(null);
          }}
        />
      ) : null}
      {view.hidden.length > 0 ? (
        <div className="ef-edit-hidden">
          <p className="ef-edit-hidden__title">Hidden here</p>
          <ul className="ef-edit-hidden__list">
            {view.hidden.map((field) => (
              <li key={field.key} className="ef-edit-hidden__item">
                <span dir="auto">{field.label}</span>
                <button
                  type="button"
                  className="ef-link-button"
                  aria-label={`Show ${field.label}`}
                  aria-disabled={busy || undefined}
                  onClick={() => {
                    if (!busy) onEdit(show(page, view, field));
                  }}
                >
                  <Icon name="eye" />
                  Show
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {view.canAddField ? (
        adding ? (
          <AddFieldForm
            requiredAllowed={view.requiredAllowed}
            kinds={kinds}
            disabled={busy}
            onCancel={() => setAdding(false)}
            onAdd={(input) => {
              const batch = addField(page, view, input, kinds);
              if (batch) onEdit(batch);
              setAdding(false);
            }}
          />
        ) : (
          <button
            type="button"
            className="ef-button ef-button--quiet ef-edit-view__add"
            aria-label={`Add a field to ${viewName(view)}`}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) setAdding(true);
            }}
          >
            <Icon name="plus" />
            Field
          </button>
        )
      ) : null}
    </section>
  );
}
