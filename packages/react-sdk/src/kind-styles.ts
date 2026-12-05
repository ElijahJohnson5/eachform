// Default styles of the field kinds' inputs and displays (ADR-0035), appended to
// `defaultStyles`. Same rules as there: every selector is scoped to an `eachform-*` class and
// every color is a host custom property with a fallback, so light and dark come from the host.

/** CSS for the field kind components, part of `defaultStyles`. */
export const kindStyles: string = `
/* Field kinds (ADR-0035). Dates keep the browser's own control: typed segment by segment with
   the keyboard, or picked; they size to their content rather than stretching. */
.eachform-field--date input,
.eachform-field--date-time input {
  width: fit-content;
  font-variant-numeric: tabular-nums;
}

.eachform-field textarea {
  min-height: 6.5em;
  line-height: 1.45;
  resize: vertical;
}

.eachform-field__hint {
  margin: 0;
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.8125em;
}

.eachform-field__count {
  font-variant-numeric: tabular-nums;
}

/* An amount: one box holding the symbol, the figures and the currency code. */
.eachform-money {
  display: flex;
  align-items: center;
  width: min(100%, 16em);
  min-height: 36px;
  box-sizing: border-box;
  border: 1px solid color-mix(in srgb, var(--eachform-color-muted, #5a6478) 45%, transparent);
  border-radius: var(--eachform-radius, 8px);
  background: var(--eachform-color-surface, #ffffff);
}

.eachform-money:has([aria-invalid='true']) {
  border-color: var(--eachform-color-danger, #b42318);
}

.eachform-money:focus-within {
  outline: 2px solid var(--eachform-color-accent, #2b4acb);
  outline-offset: 2px;
}

.eachform-field .eachform-money input {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 34px;
  padding: 6px 4px;
  border: 0;
  border-radius: 0;
  background: transparent;
  font-variant-numeric: tabular-nums;
  text-align: end;
}

.eachform-form .eachform-money input:focus-visible {
  outline: none;
}

.eachform-money__symbol,
.eachform-money__code {
  flex: none;
  color: var(--eachform-color-muted, #5a6478);
  white-space: nowrap;
}

.eachform-money__symbol {
  padding-inline-start: 10px;
}

.eachform-money__code {
  padding-inline: 4px 10px;
  font-size: 0.75em;
  font-weight: 600;
  letter-spacing: 0.04em;
}

.eachform-visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
}

/* Amounts and dates line up digit for digit down a list; long text keeps its line breaks. */
.eachform-key-value dd[data-kind='money'],
.eachform-key-value dd[data-kind='date'],
.eachform-key-value dd[data-kind='dateTime'] {
  font-variant-numeric: tabular-nums;
}

.eachform-key-value dd[data-kind='longText'] {
  white-space: pre-line;
}

.eachform-key-value__link {
  color: var(--eachform-color-accent, #2b4acb);
  text-underline-offset: 2px;
}

/* In a row, long text shows its first lines; the record's own page shows all of it. */
.eachform-list__item .eachform-key-value dd[data-kind='longText'] {
  display: -webkit-box;
  max-width: 40em;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  line-clamp: 3;
}
`;
