'use client';

// A list's order in edit mode (ADR-0035): by when records were added, or by one of its fields in
// either direction, named in words ("Due date, earliest first"). One operation batch per choice.

import { useId } from 'react';
import type { ReactNode } from 'react';

import { sortList } from './edit-ops.ts';
import type { Batch } from './edit-ops.ts';
import type { OutlinePage, OutlineView } from './types.ts';

const BY_ADDED = '';

export function ListOrderPicker({
  page,
  view,
  busy,
  onEdit,
}: {
  readonly page: OutlinePage;
  readonly view: OutlineView;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
}): ReactNode {
  const id = useId();
  const order = view.order;
  if (!order) return null;
  const current = order.sort ? `${order.sort.field}:${order.sort.direction}` : BY_ADDED;
  return (
    <div className="ef-list-order">
      <label className="ef-list-order__label" htmlFor={`${id}-order`}>
        Order
      </label>
      <select
        id={`${id}-order`}
        className="ef-input ef-list-order__select"
        value={current}
        aria-disabled={busy || undefined}
        onChange={(event) => {
          if (busy) return;
          const [field = '', direction] = event.target.value.split(':');
          onEdit(
            sortList(
              page,
              view,
              field === '' ? null : { field, direction: direction === 'desc' ? 'desc' : 'asc' },
            ),
          );
        }}
      >
        <option value={BY_ADDED}>When added</option>
        {order.fields.flatMap((field) => [
          <option key={`${field.field}:asc`} value={`${field.field}:asc`}>
            {`${field.label}, ${field.asc}`}
          </option>,
          <option key={`${field.field}:desc`} value={`${field.field}:desc`}>
            {`${field.label}, ${field.desc}`}
          </option>,
        ])}
      </select>
    </div>
  );
}
