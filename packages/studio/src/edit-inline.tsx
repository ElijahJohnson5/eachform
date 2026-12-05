'use client';

// Small edit-mode controls: text renamed in place, and the "+ Field" form.

import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { FIELD_TYPES } from './edit-ops.ts';
import type { FieldType } from './edit-ops.ts';
import { Icon } from './ui.tsx';

const MAX_LABEL = 80;

/**
 * Text renamed where it is: a button shows it, Enter or leaving the box saves, Escape keeps it.
 * An unchanged or empty name saves nothing.
 */
export function InlineName({
  value,
  what,
  disabled,
  onRename,
  className = '',
}: {
  readonly value: string;
  /** What is renamed, for its accessible name ("field “Serial”"). */
  readonly what: string;
  readonly disabled: boolean;
  readonly onRename: (name: string) => void;
  readonly className?: string;
}): ReactNode {
  const [editing, setEditing] = useState<string | null>(null);
  const save = () => {
    const name = editing?.trim() ?? '';
    setEditing(null);
    if (name !== '' && name !== value) onRename(name);
  };
  if (editing !== null) {
    return (
      <input
        className={`ef-inline-name__input ${className}`}
        aria-label={`New name for ${what}`}
        value={editing}
        maxLength={MAX_LABEL}
        autoFocus
        onChange={(event) => setEditing(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            save();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            setEditing(null);
          }
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className={`ef-inline-name ${className}`}
      aria-label={`Rename ${what}`}
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (!disabled) setEditing(value);
      }}
    >
      <span className="ef-inline-name__text" dir="auto">
        {value}
      </span>
      <Icon name="pencil" />
    </button>
  );
}

/** The "+ Field" form: a name, a type, and whether it must be filled in. */
export function AddFieldForm({
  requiredAllowed,
  disabled,
  onAdd,
  onCancel,
}: {
  readonly requiredAllowed: boolean;
  readonly disabled: boolean;
  readonly onAdd: (input: { label: string; type: FieldType; required: boolean }) => void;
  readonly onCancel: () => void;
}): ReactNode {
  const id = useId();
  const [label, setLabel] = useState('');
  const [type, setType] = useState<FieldType>('text');
  const [required, setRequired] = useState(false);
  return (
    <form
      className="ef-add-field"
      aria-label="New field"
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled || label.trim() === '') return;
        onAdd({ label: label.trim(), type, required: required && requiredAllowed });
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      <div className="ef-add-field__row">
        <label className="ef-add-field__label" htmlFor={`${id}-name`}>
          Name
        </label>
        <input
          id={`${id}-name`}
          className="ef-input"
          value={label}
          maxLength={MAX_LABEL}
          autoFocus
          onChange={(event) => setLabel(event.target.value)}
        />
      </div>
      <div className="ef-add-field__row">
        <label className="ef-add-field__label" htmlFor={`${id}-type`}>
          Type
        </label>
        <select
          id={`${id}-type`}
          className="ef-input"
          value={type}
          onChange={(event) => {
            const chosen = FIELD_TYPES.find((candidate) => candidate.value === event.target.value);
            if (chosen) setType(chosen.value);
          }}
        >
          {FIELD_TYPES.map((candidate) => (
            <option key={candidate.value} value={candidate.value}>
              {candidate.label}
            </option>
          ))}
        </select>
      </div>
      <label className="ef-add-field__check">
        <input
          type="checkbox"
          checked={required && requiredAllowed}
          disabled={!requiredAllowed}
          aria-describedby={requiredAllowed ? undefined : `${id}-required`}
          onChange={(event) => setRequired(event.target.checked)}
        />
        Required
      </label>
      {requiredAllowed ? null : (
        <p id={`${id}-required`} className="ef-add-field__hint">
          Records saved before this change have no value for it, so it can only be optional.
        </p>
      )}
      <div className="ef-add-field__actions">
        <button
          type="submit"
          className="ef-button ef-button--primary"
          disabled={disabled || label.trim() === ''}
        >
          Add field
        </button>
        <button type="button" className="ef-button ef-button--quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
