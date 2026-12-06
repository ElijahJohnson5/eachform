// Default styles for conditional fields and computed values in forms (ADR-0037), part of
// `defaultStyles`. A revealed branch hangs from a thin rule under the field it depends on and
// opens and closes by its height, so the fields below slide instead of jumping; the form's gap
// is folded in while it moves (`--eachform-reveal-gap`, the form's own gap by default). A
// computed value inside a form reads as a worked-out result, set apart from the inputs.

export const formRuleStyles = `
.eachform-reveal {
  display: grid;
  grid-template-rows: 1fr;
  opacity: 1;
  transition:
    grid-template-rows 200ms cubic-bezier(0.2, 0, 0, 1),
    margin-block-start 200ms cubic-bezier(0.2, 0, 0, 1),
    opacity 160ms ease-out;
}

.eachform-reveal[data-state='closed'] {
  grid-template-rows: 0fr;
  margin-block-start: calc(-1 * var(--eachform-reveal-gap, 14px));
  opacity: 0;
}

@starting-style {
  .eachform-reveal[data-entering] {
    grid-template-rows: 0fr;
    margin-block-start: calc(-1 * var(--eachform-reveal-gap, 14px));
    opacity: 0;
  }
}

.eachform-reveal__clip {
  min-height: 0;
  overflow: hidden;
}

/* Room for focus rings inside the clip; the rule says "belongs to the answer above". */
.eachform-reveal__body {
  display: flex;
  flex-direction: column;
  gap: var(--eachform-reveal-gap, 14px);
  padding: 3px 3px 3px 14px;
  border-inline-start: 2px solid
    color-mix(in srgb, var(--eachform-color-accent, #2b4acb) 35%, transparent);
}

@media (prefers-reduced-motion: reduce) {
  .eachform-reveal {
    transition: none;
  }
}

.eachform-field__required {
  margin-inline-start: 8px;
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.8125em;
  font-weight: 500;
}

.eachform-form > .eachform-key-value,
.eachform-reveal__body > .eachform-key-value {
  padding: 10px 14px;
  border-radius: var(--eachform-radius, 8px);
  background: color-mix(in srgb, var(--eachform-color-muted, #5a6478) 8%, transparent);
}

.eachform-form > .eachform-key-value dd,
.eachform-reveal__body > .eachform-key-value dd {
  font-variant-numeric: tabular-nums;
  font-weight: 600;
}
`;
