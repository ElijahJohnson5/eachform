// Styles of the default `Summary` (ADR-0036), part of `defaultStyles`. One hairline-ruled strip of
// numbers (no card per tile), then ranked bars in the accent on a track of the line colour. Only
// the host's custom properties set colour, so a dark theme that sets them needs nothing else.

/** The `eachform-summary` rules. */
export const summaryStyles = `/* Summaries: a strip of labelled numbers, then ranked bars. */
.eachform-summary {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.eachform-summary__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

/* One strip, divided by hairlines: the 1px gaps show the line colour behind the tiles. Tiles
   wrap and stretch, so a short last row leaves no empty cell. A tile never shrinks below its
   value (a flex item's automatic minimum is its min-content, and the value does not wrap): when
   the strip is too narrow for its numbers it puts fewer tiles on a row instead of clipping. */
.eachform-summary__tiles {
  display: flex;
  flex-wrap: wrap;
  gap: 1px;
  margin: 0;
  overflow: hidden;
  border: 1px solid var(--eachform-color-line, #dde2ea);
  border-radius: var(--eachform-radius, 8px);
  background: var(--eachform-color-line, #dde2ea);
}

.eachform-summary__tile {
  display: flex;
  box-sizing: border-box;
  flex: 1 1 9.5rem;
  flex-direction: column;
  gap: 2px;
  padding: 14px 16px 16px;
  background: var(--eachform-color-surface, #ffffff);
}

.eachform-summary__label {
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.8125em;
  font-weight: 500;
  overflow-wrap: anywhere;
}

.eachform-summary__value {
  margin: 0;
  color: var(--eachform-color-ink, #1d2433);
  font-size: 1.75em;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.015em;
  line-height: 1.2;
  /* A number and its "+" stay together; values are short (large ones are abbreviated). */
  white-space: nowrap;
}

.eachform-summary__link {
  margin: auto 0 0;
  padding-top: 6px;
  font-size: 0.875em;
}

/* A tile's link reads as a text link, not the row-action button. */
.eachform-summary__link a.eachform-link,
.eachform-summary__link button.eachform-link {
  min-height: 24px;
  padding: 0;
  border: 0;
  background: none;
  font-size: 1em;
}

.eachform-summary__link a.eachform-link:hover {
  text-decoration: underline;
  text-underline-offset: 3px;
}

.eachform-summary__groups {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr));
  gap: 16px;
}

.eachform-summary__group {
  min-width: 0;
  padding: 14px 16px 16px;
  border: 1px solid var(--eachform-color-line, #dde2ea);
  border-radius: var(--eachform-radius, 8px);
  background: var(--eachform-color-surface, #ffffff);
}

.eachform-summary__heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}

.eachform-summary__title {
  margin: 0;
  color: var(--eachform-color-ink, #1d2433);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.eachform-summary__total {
  margin: 0;
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.875em;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* Rows share the list's columns (subgrid), so every bar starts and ends at the same place. */
.eachform-summary__rows {
  display: grid;
  grid-template-columns: minmax(5rem, 9rem) minmax(0, 1fr) auto;
  gap: 8px 12px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.eachform-summary__row {
  display: grid;
  grid-column: 1 / -1;
  grid-template-columns: subgrid;
  align-items: center;
  row-gap: 4px;
  font-size: 0.9375em;
}

.eachform-summary__row-label {
  min-width: 0;
  color: var(--eachform-color-ink, #1d2433);
  overflow-wrap: anywhere;
}

.eachform-summary__row-value {
  grid-column: 3;
  color: var(--eachform-color-ink, #1d2433);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  text-align: end;
  white-space: nowrap;
}

.eachform-summary__bar {
  display: block;
  height: 8px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--eachform-color-line, #dde2ea) 70%, transparent);
}

.eachform-summary__fill {
  display: block;
  height: 100%;
  min-inline-size: 2px;
  border-radius: 4px;
  background: var(--eachform-color-accent, #2b4acb);
}

.eachform-summary__row--others .eachform-summary__row-label,
.eachform-summary__row--others .eachform-summary__row-value {
  color: var(--eachform-color-muted, #5a6478);
  font-weight: 500;
}

.eachform-summary__empty,
.eachform-summary__note {
  margin: 0;
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.875em;
}

/* Narrow summaries (a phone, a drawer): label and value on a line, the bar under them. */
@container (max-width: 420px) {
  .eachform-summary__tile {
    padding: 12px 14px 14px;
  }

  .eachform-summary__value {
    font-size: 1.5em;
  }

  .eachform-summary__rows {
    grid-template-columns: minmax(0, 1fr) auto;
  }

  .eachform-summary__row-value {
    grid-column: 2;
    grid-row: 1;
  }

  .eachform-summary__bar {
    grid-column: 1 / -1;
  }
}

/* Very narrow (a side panel): smaller figures, so most values still sit two to a row. */
@container (max-width: 280px) {
  .eachform-summary__value {
    font-size: 1.25em;
  }
}

@media (forced-colors: active) {
  .eachform-summary__fill {
    background: CanvasText;
  }

  .eachform-summary__bar {
    outline: 1px solid CanvasText;
  }
}
`;
