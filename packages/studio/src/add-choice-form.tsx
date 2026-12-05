'use client';

// A new choice for a choice field in edit mode (ADR-0035): one name, added last. Adding a choice
// keeps every saved record valid, so it can be published even once the field is live.

import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { choiceValue } from './edit-kinds.ts';

const MAX_LABEL = 80;

export function AddChoiceForm({
  field,
  choices,
  disabled,
  onAdd,
  onCancel,
}: {
  /** The field's label. */
  readonly field: string;
  /** Its choices now. */
  readonly choices: readonly { readonly value: string; readonly label: string }[];
  readonly disabled: boolean;
  readonly onAdd: (label: string) => void;
  readonly onCancel: () => void;
}): ReactNode {
  const id = useId();
  const [label, setLabel] = useState('');
  const value = choiceValue(label);
  const taken = value !== '' && choices.some((choice) => choice.value === value);
  return (
    <form
      className="ef-add-field ef-add-choice"
      aria-label={`New choice for ${field}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!disabled && value !== '' && !taken) onAdd(label.trim());
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      <div className="ef-add-field__row ef-add-field__row--top">
        <label className="ef-add-field__label" htmlFor={`${id}-choice`}>
          New choice
        </label>
        <div className="ef-add-field__stack">
          <input
            id={`${id}-choice`}
            className="ef-input"
            value={label}
            maxLength={MAX_LABEL}
            autoFocus
            aria-describedby={`${id}-choices`}
            aria-invalid={taken || undefined}
            onChange={(event) => setLabel(event.target.value)}
          />
          <p id={`${id}-choices`} className="ef-add-field__hint">
            {taken
              ? `“${field}” already has this choice.`
              : `Added after ${choices.map((choice) => `“${choice.label}”`).join(', ')}.`}
          </p>
        </div>
      </div>
      <div className="ef-add-field__actions">
        <button
          type="submit"
          className="ef-button ef-button--primary"
          disabled={disabled || value === '' || taken}
        >
          Add choice
        </button>
        <button type="button" className="ef-button ef-button--quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
