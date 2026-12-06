'use client';

// One view's fields in edit mode: rename in place, reorder by dragging or with the keyboard
// (pick up with Space or Enter, move with the arrow keys, drop with Space or Enter, Escape puts it
// back), hide, show again, "+ Field", and (ADR-0037) when a field shows or is required and
// "+ Computed value". Each gesture is one operation batch.

import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { AddChoiceForm } from './add-choice-form.tsx';
import { AddFieldForm } from './add-field-form.tsx';
import { BoardSettings } from './edit-board.tsx';
import { ComputedBuilder } from './edit-computed.tsx';
import { InlineName } from './edit-inline.tsx';
import { addChoice, addField, hide, renameField, reorder, show } from './edit-ops.ts';
import type { Batch } from './edit-ops.ts';
import { useReorder } from './edit-reorder.ts';
import { computableFields, removeComputed } from './edit-rules-ops.ts';
import { FieldRules } from './edit-rules.tsx';
import { ListOrderPicker } from './list-order.tsx';
import type { DraftOutline, OutlinePage, OutlineView } from './types.ts';
import { Icon } from './ui.tsx';

const VIEW_WORDS: Readonly<Record<string, string>> = {
  list: 'List',
  detail: 'Details',
  edit: 'Edit form',
  create: 'New-record form',
  action: 'Form',
  summary: 'Summary',
  board: 'Board',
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
  /**
   * The field types and references the host supports, for "+ Field", and what it works out in
   * pages (conditions, computed values).
   */
  readonly kinds?: Pick<DraftOutline, 'fieldTypes' | 'references' | 'expressions'>;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
  /** Says something to screen readers (politely). */
  readonly announce: (text: string) => void;
}): ReactNode {
  const hintId = useId();
  const [adding, setAdding] = useState(false);
  /** The choice field a new choice is being written for. */
  const [choosing, setChoosing] = useState<string | null>(null);
  /** The entry whose rules are open. */
  const [ruling, setRuling] = useState<string | null>(null);
  const [computing, setComputing] = useState(false);
  const recordView = ['list', 'detail', 'edit', 'create'].includes(view.kind);
  const conditions =
    recordView &&
    (kinds.expressions ?? []).includes('conditions') &&
    (view.conditionFields ?? []).length > 0;
  const computed =
    recordView &&
    (kinds.expressions ?? []).includes('computed') &&
    (computableFields(view, 'multiply').length > 0 ||
      computableFields(view, 'daysBetween').length > 0);
  const keys = view.fields.map((field) => field.key);
  const byKey = new Map(view.fields.map((field) => [field.key, field]));
  const reorderer = useReorder({
    keys,
    labelOf: (key) => byKey.get(key)?.label ?? key,
    busy,
    idPrefix: hintId,
    commit: (next) => onEdit(reorder(page, view, next)),
    announce,
  });
  const { order } = reorderer;

  return (
    <section className="ef-edit-view" aria-label={viewName(view)}>
      <h5 className="ef-edit-view__name">{viewName(view)}</h5>
      <p id={hintId} className="ef-visually-hidden">
        To move a field, press Space or Enter on its handle, then the arrow keys.
      </p>
      {view.order ? <ListOrderPicker page={page} view={view} busy={busy} onEdit={onEdit} /> : null}
      {view.board ? <BoardSettings page={page} view={view} busy={busy} onEdit={onEdit} /> : null}
      {view.board && order.length > 0 ? (
        <p className="ef-edit-view__empty">Card fields: the first is the card’s title.</p>
      ) : null}
      {order.length === 0 ? <p className="ef-edit-view__empty">No fields shown.</p> : null}
      <ol className="ef-edit-fields">
        {order.map((key, index) => {
          const field = byKey.get(key);
          if (!field) return null;
          const lifted = reorderer.lifted === key;
          return (
            <li
              key={key}
              className={`ef-edit-field${lifted ? ' ef-edit-field--lifted' : ''}${reorderer.dragged === key ? ' ef-edit-field--dragging' : ''}`}
              data-testid="edit-field"
              {...reorderer.dragProps(key, index)}
            >
              <button
                type="button"
                id={reorderer.handleId(key)}
                className="ef-edit-field__handle"
                aria-label={`Move ${field.label}, position ${index + 1} of ${order.length}`}
                aria-describedby={hintId}
                aria-pressed={lifted}
                aria-disabled={busy || undefined}
                onKeyDown={(event) => reorderer.onHandleKey(event, key)}
                onBlur={() => reorderer.onHandleBlur(key)}
              >
                <Icon name="grip" />
              </button>
              <InlineName
                value={field.label}
                what={`field “${field.label}”`}
                disabled={busy}
                onRename={(label) => onEdit(renameField(page, view, field, label))}
              />
              {conditions && field.kind !== 'input' ? (
                <button
                  type="button"
                  className={`ef-edit-field__choice${field.visibleWhen || field.requiredWhen ? ' ef-edit-field__choice--on' : ''}`}
                  aria-label={`Rules for ${field.label}`}
                  title="When it shows or is required"
                  aria-expanded={ruling === key}
                  aria-disabled={busy || undefined}
                  onClick={() => {
                    if (!busy) setRuling(ruling === key ? null : key);
                  }}
                >
                  <Icon name="branch" />
                  <span aria-hidden="true">Rules</span>
                </button>
              ) : null}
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
                aria-label={
                  field.kind === 'computed' ? `Remove ${field.label}` : `Hide ${field.label}`
                }
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (busy) return;
                  onEdit(
                    field.kind === 'computed'
                      ? removeComputed(page, view, field)
                      : hide(page, view, field),
                  );
                }}
              >
                <Icon name={field.kind === 'computed' ? 'close' : 'eyeOff'} />
              </button>
              {field.computed || (ruling !== key && (field.visibleWhen || field.requiredWhen)) ? (
                <ul className="ef-edit-field__rules" aria-label={`How ${field.label} works`}>
                  {field.computed ? (
                    <li className="ef-edit-field__rule ef-edit-field__rule--computed">
                      <Icon name="equals" />
                      <span>{field.computed.text}</span>
                    </li>
                  ) : null}
                  {/* While its rules are open, they read there (with Change), not twice. */}
                  {(ruling === key ? [] : [field.visibleWhen, field.requiredWhen]).map((rule) =>
                    rule ? (
                      <li key={rule.text} className="ef-edit-field__rule">
                        <Icon name="branch" />
                        <span>{rule.text}</span>
                      </li>
                    ) : null,
                  )}
                </ul>
              ) : null}
              {ruling === key ? (
                <FieldRules page={page} view={view} entry={field} busy={busy} onEdit={onEdit} />
              ) : null}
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
      {computed ? (
        computing ? (
          <ComputedBuilder
            page={page}
            view={view}
            busy={busy}
            onCancel={() => setComputing(false)}
            onEdit={(next) => {
              onEdit(next);
              setComputing(false);
            }}
          />
        ) : (
          <button
            type="button"
            className="ef-button ef-button--quiet ef-edit-view__add"
            aria-label={`Add a computed value to ${viewName(view)}`}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) setComputing(true);
            }}
          >
            <Icon name="equals" />
            Computed value
          </button>
        )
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
