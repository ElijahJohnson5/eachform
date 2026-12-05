'use client';

// The "+ Field" form: a name, the kind of field in plain words (`edit-kinds.ts`), what that kind
// needs (a currency, the choices), and whether it must be filled in.

import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import {
  CURRENCIES,
  MAX_CHOICES,
  choicesFrom,
  currencyName,
  fieldTypeOptions,
} from './edit-kinds.ts';
import type { NewField } from './edit-kinds.ts';
import type { DraftOutline } from './types.ts';

const MAX_LABEL = 80;

export function AddFieldForm({
  requiredAllowed,
  kinds,
  disabled,
  onAdd,
  onCancel,
}: {
  readonly requiredAllowed: boolean;
  /** The field types and references the host supports. */
  readonly kinds: Pick<DraftOutline, 'fieldTypes' | 'references'>;
  readonly disabled: boolean;
  readonly onAdd: (input: NewField) => void;
  readonly onCancel: () => void;
}): ReactNode {
  const id = useId();
  const options = fieldTypeOptions(kinds);
  const [label, setLabel] = useState('');
  const [type, setType] = useState('text');
  const [currency, setCurrency] = useState<string>('USD');
  const [choiceText, setChoiceText] = useState('');
  const [required, setRequired] = useState(false);
  const needs = options.find((option) => option.value === type)?.needs;
  const choices = choicesFrom(choiceText);
  const complete = label.trim() !== '' && (needs !== 'choices' || choices.length > 0);
  return (
    <form
      className="ef-add-field"
      aria-label="New field"
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled || !complete) return;
        onAdd({
          label: label.trim(),
          type,
          required: required && requiredAllowed,
          ...(needs === 'currency' ? { currency } : {}),
          ...(needs === 'choices' ? { choices } : {}),
        });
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
          onChange={(event) => setType(event.target.value)}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </div>
      {needs === 'currency' ? (
        <div className="ef-add-field__row">
          <label className="ef-add-field__label" htmlFor={`${id}-currency`}>
            Currency
          </label>
          <select
            id={`${id}-currency`}
            className="ef-input"
            value={currency}
            onChange={(event) => setCurrency(event.target.value)}
          >
            {CURRENCIES.map((code) => (
              <option key={code} value={code}>
                {currencyName(code)}
              </option>
            ))}
          </select>
        </div>
      ) : null}
      {needs === 'choices' ? (
        <div className="ef-add-field__row ef-add-field__row--top">
          <label className="ef-add-field__label" htmlFor={`${id}-choices`}>
            Choices
          </label>
          <div className="ef-add-field__stack">
            <textarea
              id={`${id}-choices`}
              className="ef-input ef-add-field__choices"
              rows={3}
              value={choiceText}
              aria-describedby={`${id}-choices-hint`}
              onChange={(event) => setChoiceText(event.target.value)}
            />
            <p id={`${id}-choices-hint`} className="ef-add-field__hint">
              One per line, in the order lists sort by. Up to {MAX_CHOICES}; more can be added
              later, even after publishing.
            </p>
          </div>
        </div>
      ) : null}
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
          disabled={disabled || !complete}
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
