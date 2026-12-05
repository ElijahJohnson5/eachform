'use client';

// A summary view in edit mode (ADR-0036): its tiles and breakdowns, each renamed in place and
// reordered by dragging or with the keyboard, like a view's fields. What a tile counts stays as
// it is (ask Studio to change it). Each gesture is one operation batch.

import { useId } from 'react';
import type { ReactNode } from 'react';

import { viewName } from './edit-fields.tsx';
import { InlineName } from './edit-inline.tsx';
import { renameSummaryItem, reorderSummary } from './edit-ops.ts';
import type { Batch, SummaryPart } from './edit-ops.ts';
import { useReorder } from './edit-reorder.ts';
import type { OutlinePage, OutlineSummaryItem, OutlineView } from './types.ts';
import { Icon } from './ui.tsx';

/** `amountCents` → `amount cents`. */
function words(name: string): string {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll(/[_-]+/g, ' ')
    .toLowerCase();
}

const text = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : '';

/** What a tile or group counts, in a few plain words: “How many, where status is open”. */
export function measureText(item: OutlineSummaryItem, part: SummaryPart): string {
  const field = text(item['field']);
  const money = item['format'] === 'money';
  // A money field holds minor units (`amountCents`): its total reads as an amount.
  const amount = money ? words(field).replace(/ (cents|minor units?)$/, '') : words(field);
  const what = item['op'] === 'sum' && field !== '' ? `Total ${amount}` : 'How many';
  const currency = money ? ` (${text(item['currency'])})` : '';
  const where = item['where'];
  const conditions =
    typeof where === 'object' && where !== null
      ? Object.entries(where).map(([name, constant]) => {
          const value =
            typeof constant === 'object' && constant !== null && 'const' in constant
              ? text(constant.const)
              : '';
          return `${words(name)} is ${words(value)}`;
        })
      : [];
  const by = part === 'groups' ? ` by ${words(text(item['by']))}` : '';
  return `${what}${currency}${by}${conditions.length > 0 ? `, where ${conditions.join(' and ')}` : ''}`;
}

function SummaryItems({
  page,
  view,
  part,
  busy,
  onEdit,
  announce,
}: {
  readonly page: OutlinePage;
  readonly view: OutlineView;
  readonly part: SummaryPart;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
  readonly announce: (text: string) => void;
}): ReactNode {
  const hintId = useId();
  const items = view.summary?.[part] ?? [];
  const byId = new Map(items.map((item) => [item.id, item]));
  const noun = part === 'tiles' ? 'tile' : 'breakdown';
  const reorderer = useReorder({
    keys: items.map((item) => item.id),
    labelOf: (id) => byId.get(id)?.label ?? id,
    busy,
    idPrefix: hintId,
    commit: (order) => onEdit(reorderSummary(page, view, part, order)),
    announce,
  });
  if (items.length === 0) return null;
  const { order } = reorderer;
  return (
    <div className="ef-edit-summary__part">
      <h6 className="ef-edit-summary__heading">{part === 'tiles' ? 'Tiles' : 'Breakdowns'}</h6>
      <p id={hintId} className="ef-visually-hidden">
        To move a {noun}, press Space or Enter on its handle, then the arrow keys.
      </p>
      <ol className="ef-edit-fields" aria-label={part === 'tiles' ? 'Tiles' : 'Breakdowns'}>
        {order.map((id, index) => {
          const item = byId.get(id);
          if (!item) return null;
          const lifted = reorderer.lifted === id;
          return (
            <li
              key={id}
              className={`ef-edit-field ef-edit-field--summary${lifted ? ' ef-edit-field--lifted' : ''}${reorderer.dragged === id ? ' ef-edit-field--dragging' : ''}`}
              data-testid="edit-summary-item"
              {...reorderer.dragProps(id, index)}
            >
              <button
                type="button"
                id={reorderer.handleId(id)}
                className="ef-edit-field__handle"
                aria-label={`Move ${item.label}, position ${index + 1} of ${order.length}`}
                aria-describedby={hintId}
                aria-pressed={lifted}
                aria-disabled={busy || undefined}
                onKeyDown={(event) => reorderer.onHandleKey(event, id)}
                onBlur={() => reorderer.onHandleBlur(id)}
              >
                <Icon name="grip" />
              </button>
              <span className="ef-edit-field__body">
                <InlineName
                  value={item.label}
                  what={`${noun} “${item.label}”`}
                  disabled={busy}
                  onRename={(label) => onEdit(renameSummaryItem(page, view, part, id, label))}
                />
                <span className="ef-edit-field__note">{measureText(item, part)}</span>
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** A summary view's tiles and breakdowns in edit mode. */
export function SummaryFields({
  page,
  view,
  busy,
  onEdit,
  announce,
}: {
  readonly page: OutlinePage;
  readonly view: OutlineView;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
  readonly announce: (text: string) => void;
}): ReactNode {
  return (
    <section className="ef-edit-view ef-edit-summary" aria-label={viewName(view)}>
      <h5 className="ef-edit-view__name">{viewName(view)}</h5>
      <SummaryItems
        page={page}
        view={view}
        part="tiles"
        busy={busy}
        onEdit={onEdit}
        announce={announce}
      />
      <SummaryItems
        page={page}
        view={view}
        part="groups"
        busy={busy}
        onEdit={onEdit}
        announce={announce}
      />
      <p className="ef-edit-view__empty">
        To change what a number counts, ask Studio (for example “count only open jobs”).
      </p>
    </section>
  );
}
