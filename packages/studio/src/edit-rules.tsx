'use client';

// When a field shows and when it must be filled in (ADR-0037), built as the sentence it is:
// "Show “Reason” only when [Status] [is] [Rejected]". Each blank is a native control (a select
// for fields, comparisons and choices; a text, number or date box for values), so it works with
// the keyboard and a screen reader as it is. Saving sends one `setFieldCondition` batch; the
// conversation shows it in plain words with Undo, and the preview follows.

import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import type { Batch } from './edit-ops.ts';
import {
  comparisonWords,
  comparisonsOf,
  conditionOf,
  readableFields,
  sentenceOf,
  setRule,
  startSentence,
  takesValue,
} from './edit-rules-ops.ts';
import type { Comparison, RuleKind, Sentence } from './edit-rules-ops.ts';
import type { ConditionField, OutlineField, OutlinePage, OutlineView } from './types.ts';

/** The value blank(s) of a sentence, as the field's type needs. */
function ValueBlank({
  id,
  field,
  sentence,
  onChange,
}: {
  readonly id: string;
  readonly field: ConditionField;
  readonly sentence: Sentence;
  readonly onChange: (next: Sentence) => void;
}): ReactNode {
  const set = (value: string): void => onChange({ ...sentence, value });
  if (sentence.comparison === 'oneOf') {
    return (
      <fieldset className="ef-rule__choices">
        <legend className="ef-visually-hidden">Which {field.label}</legend>
        {(field.choices ?? []).map((choice) => (
          <label key={choice.value} className="ef-rule__choice">
            <input
              type="checkbox"
              checked={sentence.values.includes(choice.value)}
              onChange={(event) =>
                onChange({
                  ...sentence,
                  values: event.target.checked
                    ? [...sentence.values, choice.value]
                    : sentence.values.filter((value) => value !== choice.value),
                })
              }
            />
            {choice.label}
          </label>
        ))}
      </fieldset>
    );
  }
  if (field.type === 'choice' || field.type === 'boolean') {
    const options =
      field.type === 'boolean'
        ? [
            { value: 'true', label: 'yes' },
            { value: 'false', label: 'no' },
          ]
        : (field.choices ?? []);
    return (
      <select
        id={id}
        className="ef-rule__blank"
        aria-label="Value"
        value={sentence.value}
        onChange={(event) => set(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    );
  }
  if (field.type === 'date' || field.type === 'dateTime') {
    const today = sentence.value === 'today';
    return (
      <span className="ef-rule__date">
        <select
          id={id}
          className="ef-rule__blank"
          aria-label="Day"
          value={today ? 'today' : 'date'}
          onChange={(event) => set(event.target.value === 'today' ? 'today' : '')}
        >
          <option value="today">today</option>
          <option value="date">a date…</option>
        </select>
        {today ? null : (
          <input
            type="date"
            className="ef-rule__blank ef-rule__blank--box"
            aria-label="Date"
            value={sentence.value}
            onChange={(event) => set(event.target.value)}
          />
        )}
      </span>
    );
  }
  const numeric = field.type === 'number' || field.type === 'money';
  return (
    <span className="ef-rule__box">
      <input
        id={id}
        className="ef-rule__blank ef-rule__blank--box"
        aria-label={field.type === 'money' ? `Amount in ${field.currency ?? ''}` : 'Value'}
        inputMode={numeric ? 'decimal' : undefined}
        size={numeric ? 8 : 14}
        value={sentence.value}
        onChange={(event) => set(event.target.value)}
      />
      {field.type === 'money' && field.currency ? (
        <span className="ef-rule__unit" aria-hidden="true">
          {field.currency}
        </span>
      ) : null}
    </span>
  );
}

/** One rule being written: the sentence with its blanks, Save and Cancel. */
function SentenceForm({
  lead,
  fields,
  initial,
  busy,
  onSave,
  onCancel,
}: {
  /** The words before the blanks: "Show “Reason” only when". */
  readonly lead: string;
  readonly fields: readonly ConditionField[];
  readonly initial: Sentence;
  readonly busy: boolean;
  readonly onSave: (sentence: Sentence) => void;
  readonly onCancel: () => void;
}): ReactNode {
  const id = useId();
  const [sentence, setSentence] = useState(initial);
  const field = fields.find((item) => item.field === sentence.field) ?? fields[0];
  if (field === undefined) return null;
  const ready = conditionOf(sentence, fields) !== null;
  return (
    <form
      className="ef-rule__form"
      aria-label={lead}
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && ready) onSave(sentence);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onCancel();
      }}
    >
      <p className="ef-rule__sentence">
        <span className="ef-rule__lead">{lead}</span>{' '}
        <select
          className="ef-rule__blank"
          aria-label="Field"
          autoFocus
          value={field.field}
          onChange={(event) => {
            const next = fields.find((item) => item.field === event.target.value);
            if (next) setSentence(startSentence(next));
          }}
        >
          {fields.map((item) => (
            <option key={item.field} value={item.field}>
              {item.label}
            </option>
          ))}
        </select>{' '}
        <select
          className="ef-rule__blank"
          aria-label="How to compare"
          value={sentence.comparison}
          onChange={(event) => {
            const comparison = comparisonsOf(field).find((item) => item === event.target.value);
            if (comparison) setSentence({ ...sentence, comparison });
          }}
        >
          {comparisonsOf(field).map((comparison: Comparison) => (
            <option key={comparison} value={comparison}>
              {comparisonWords(comparison)}
            </option>
          ))}
        </select>
        {takesValue(sentence.comparison) ? (
          <>
            {' '}
            <ValueBlank
              id={`${id}-value`}
              field={field}
              sentence={sentence}
              onChange={setSentence}
            />
          </>
        ) : null}
      </p>
      <div className="ef-rule__actions">
        <button type="submit" className="ef-button ef-button--primary" disabled={busy || !ready}>
          Save
        </button>
        <button type="button" className="ef-button ef-button--quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

const RULE_WORDS: Readonly<
  Record<RuleKind, { readonly add: string; readonly lead: (label: string) => string }>
> = {
  visibleWhen: {
    add: 'Show only when…',
    lead: (label) => `Show “${label}” only when`,
  },
  requiredWhen: {
    add: 'Required when…',
    lead: (label) => `“${label}” is required when`,
  },
};

/** One rule of an entry: its sentence and Change/Remove, or the button that starts it. */
function RuleRow({
  page,
  view,
  entry,
  rule,
  busy,
  onEdit,
}: {
  readonly page: OutlinePage;
  readonly view: OutlineView;
  readonly entry: OutlineField;
  readonly rule: RuleKind;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
}): ReactNode {
  const [writing, setWriting] = useState(false);
  const fields = readableFields(view, entry, rule);
  const saved = entry[rule];
  const words = RULE_WORDS[rule];
  const first = fields[0];
  if (writing && first !== undefined) {
    const initial = (saved && sentenceOf(saved.condition, fields)) ?? startSentence(first);
    return (
      <SentenceForm
        lead={words.lead(entry.label)}
        fields={fields}
        initial={initial}
        busy={busy}
        onCancel={() => setWriting(false)}
        onSave={(sentence) => {
          const condition = conditionOf(sentence, fields);
          setWriting(false);
          if (condition) onEdit(setRule(page, view, entry, rule, condition));
        }}
      />
    );
  }
  if (saved) {
    return (
      <div className="ef-rule__saved">
        <p className="ef-rule__text">{saved.text}</p>
        <div className="ef-rule__saved-actions">
          {first === undefined ? null : (
            <button
              type="button"
              className="ef-link-button"
              aria-label={`Change when ${entry.label} ${rule === 'visibleWhen' ? 'shows' : 'is required'}`}
              aria-disabled={busy || undefined}
              onClick={() => {
                if (!busy) setWriting(true);
              }}
            >
              Change
            </button>
          )}
          <button
            type="button"
            className="ef-link-button"
            aria-label={
              rule === 'visibleWhen'
                ? `Always show ${entry.label}`
                : `Stop requiring ${entry.label}`
            }
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) onEdit(setRule(page, view, entry, rule, null));
            }}
          >
            {rule === 'visibleWhen' ? 'Always show' : 'Not required'}
          </button>
        </div>
      </div>
    );
  }
  if (first === undefined) {
    return (
      <p className="ef-rule__none">
        {rule === 'visibleWhen' && (view.kind === 'edit' || view.kind === 'create')
          ? `“${entry.label}” can only depend on fields above it. Move one above it first.`
          : `There is no other field for “${entry.label}” to depend on.`}
      </p>
    );
  }
  return (
    <button
      type="button"
      className="ef-button ef-button--quiet ef-rule__add"
      aria-disabled={busy || undefined}
      onClick={() => {
        if (!busy) setWriting(true);
      }}
    >
      {words.add}
    </button>
  );
}

/** The rules of one entry: when it shows and, for a form field, when it must be filled in. */
export function FieldRules({
  page,
  view,
  entry,
  busy,
  onEdit,
}: {
  readonly page: OutlinePage;
  readonly view: OutlineView;
  readonly entry: OutlineField;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
}): ReactNode {
  const form = view.kind === 'edit' || view.kind === 'create';
  return (
    <section className="ef-rule" aria-label={`Rules for ${entry.label}`}>
      <RuleRow
        page={page}
        view={view}
        entry={entry}
        rule="visibleWhen"
        busy={busy}
        onEdit={onEdit}
      />
      {form && entry.kind === 'control' ? (
        <RuleRow
          page={page}
          view={view}
          entry={entry}
          rule="requiredWhen"
          busy={busy}
          onEdit={onEdit}
        />
      ) : null}
    </section>
  );
}
