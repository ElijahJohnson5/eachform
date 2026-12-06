'use client';

// "+ Computed value" (ADR-0037): a named value worked out from the record's own fields, written
// as the equation it is: "Total = [Quantity] [×] [Unit price]", or "Days open = days from [the
// record was created] to [today]". Underneath, what it reads as in words. Saving sends one
// `addComputedField` batch; the value shows at the end of the view, formatted like its fields
// (an amount in its currency), and in a form it updates as people type.

import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import type { Batch } from './edit-ops.ts';
import { addComputed, computableFields, computationOf, computationText } from './edit-rules-ops.ts';
import type { OperandChoice, Operation } from './edit-rules-ops.ts';
import type { ConditionField, OutlinePage, OutlineView } from './types.ts';

const MAX_LABEL = 80;

const OPERATIONS: readonly { readonly value: Operation; readonly label: string }[] = [
  { value: 'multiply', label: '× times' },
  { value: 'add', label: '+ plus' },
  { value: 'subtract', label: '− minus' },
  { value: 'daysBetween', label: 'days between' },
];

/** An operand choice as a select value: `field:<name>`, `today`, `created` or `number`. */
function choiceKey(choice: OperandChoice): string {
  return choice.kind === 'field' ? `field:${choice.field}` : choice.kind;
}

function choiceFrom(key: string, previous: OperandChoice): OperandChoice {
  if (key.startsWith('field:')) return { kind: 'field', field: key.slice('field:'.length) };
  if (key === 'today') return { kind: 'today' };
  if (key === 'created') return { kind: 'created' };
  return { kind: 'number', text: previous.kind === 'number' ? previous.text : '' };
}

/** The first two choices an operation starts with. */
function startOf(
  operation: Operation,
  fields: readonly ConditionField[],
): readonly [OperandChoice, OperandChoice] {
  const [first, second] = fields;
  if (operation === 'daysBetween') {
    return [first ? { kind: 'field', field: first.field } : { kind: 'created' }, { kind: 'today' }];
  }
  return [
    first ? { kind: 'field', field: first.field } : { kind: 'number', text: '' },
    second ? { kind: 'field', field: second.field } : { kind: 'number', text: '' },
  ];
}

function OperandBlank({
  label,
  operation,
  fields,
  canUseCreated,
  value,
  onChange,
}: {
  readonly label: string;
  readonly operation: Operation;
  readonly fields: readonly ConditionField[];
  readonly canUseCreated: boolean;
  readonly value: OperandChoice;
  readonly onChange: (next: OperandChoice) => void;
}): ReactNode {
  const days = operation === 'daysBetween';
  return (
    <span className="ef-rule__box">
      <select
        className="ef-rule__blank"
        aria-label={label}
        value={choiceKey(value)}
        onChange={(event) => onChange(choiceFrom(event.target.value, value))}
      >
        {fields.map((field) => (
          <option key={field.field} value={`field:${field.field}`}>
            {field.label}
          </option>
        ))}
        {days ? <option value="today">today</option> : null}
        {days && canUseCreated ? <option value="created">the record was created</option> : null}
        {days ? null : <option value="number">a number…</option>}
      </select>
      {value.kind === 'number' ? (
        <input
          className="ef-rule__blank ef-rule__blank--box"
          aria-label={`${label}: number`}
          inputMode="decimal"
          size={6}
          value={value.text}
          onChange={(event) => onChange({ kind: 'number', text: event.target.value })}
        />
      ) : null}
    </span>
  );
}

export function ComputedBuilder({
  page,
  view,
  busy,
  onEdit,
  onCancel,
}: {
  readonly page: OutlinePage;
  readonly view: OutlineView;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
  readonly onCancel: () => void;
}): ReactNode {
  const id = useId();
  const firstOperation: Operation =
    computableFields(view, 'multiply').length > 0 ? 'multiply' : 'daysBetween';
  const [label, setLabel] = useState('');
  const [operation, setOperation] = useState<Operation>(firstOperation);
  const [[left, right], setOperands] = useState(() =>
    startOf(firstOperation, computableFields(view, firstOperation)),
  );
  const fields = computableFields(view, operation);
  const name = label.trim();
  const taken =
    name !== '' && view.fields.some((field) => field.label.toLowerCase() === name.toLowerCase());
  const compute = computationOf(operation, left, right);
  const ready = name !== '' && !taken && compute !== null;
  const reads = computationText(operation, left, right, fields);
  // A new record has no creation time yet.
  const canUseCreated = view.kind !== 'create';
  const operationSelect = (
    <select
      className="ef-rule__blank ef-rule__blank--operator"
      aria-label="Operation"
      value={operation}
      onChange={(event) => {
        const next = OPERATIONS.find((item) => item.value === event.target.value)?.value;
        if (next === undefined) return;
        setOperation(next);
        setOperands(startOf(next, computableFields(view, next)));
      }}
    >
      {OPERATIONS.map((item) => (
        <option key={item.value} value={item.value}>
          {item.label}
        </option>
      ))}
    </select>
  );
  const operand = (side: 'left' | 'right'): ReactNode => (
    <OperandBlank
      label={side === 'left' ? 'First value' : 'Second value'}
      operation={operation}
      fields={fields}
      canUseCreated={canUseCreated}
      value={side === 'left' ? left : right}
      onChange={(next) => setOperands(side === 'left' ? [next, right] : [left, next])}
    />
  );
  return (
    <form
      className="ef-add-field ef-computed"
      aria-label={`New computed value in ${view.title ?? 'this view'}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && ready) onEdit(addComputed(page, view, name, compute));
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      <p className="ef-rule__sentence ef-computed__equation">
        <input
          id={`${id}-name`}
          className="ef-rule__blank ef-rule__blank--box ef-computed__name"
          aria-label="Name"
          placeholder="Name"
          maxLength={MAX_LABEL}
          size={12}
          autoFocus
          aria-invalid={taken || undefined}
          aria-describedby={`${id}-reads`}
          value={label}
          onChange={(event) => setLabel(event.target.value)}
        />
        <span className="ef-computed__equals" aria-hidden="true">
          =
        </span>
        {operation === 'daysBetween' ? (
          <>
            {operationSelect} <span className="ef-rule__lead">from</span> {operand('left')}{' '}
            <span className="ef-rule__lead">to</span> {operand('right')}
          </>
        ) : (
          <>
            {operand('left')} {operationSelect} {operand('right')}
          </>
        )}
      </p>
      <p id={`${id}-reads`} className="ef-add-field__hint">
        {taken
          ? `This view already shows “${name}”. Pick another name.`
          : `${name === '' ? 'It' : `“${name}”`} ${operation === 'daysBetween' ? 'counts' : 'is'} ${reads}.`}
      </p>
      <div className="ef-add-field__actions">
        <button type="submit" className="ef-button ef-button--primary" disabled={busy || !ready}>
          Add value
        </button>
        <button type="button" className="ef-button ef-button--quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
