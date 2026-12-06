// The stylesheet for the default components (`components.tsx`), as a string a host puts in a
// `<style>` element or a shadow root (`@eachform/react/styles`). Optional: a host that maps every
// component to its own design system needs none of it. Every rule is scoped to an `eachform-*`
// class, and every choice a host may want to change is a custom property with a fallback:
//
//   --eachform-font, --eachform-color-ink, --eachform-color-muted, --eachform-color-line,
//   --eachform-color-surface, --eachform-color-accent, --eachform-color-accent-ink,
//   --eachform-color-success, --eachform-color-warning, --eachform-color-danger,
//   --eachform-color-info, --eachform-color-marker (draft previews), --eachform-radius

import { boardStyles } from './default-styles-board.ts';
import { pageStyles } from './default-styles-pages.ts';
import { summaryStyles } from './default-styles-summary.ts';
import { formRuleStyles } from './form-rule-styles.ts';
import { kindStyles } from './kind-styles.ts';

/**
 * Only the default `Board`'s rules (included in `defaultStyles`): for a host that maps its own
 * components but keeps the default board, styled through the custom properties above.
 */
export { boardStyles } from './default-styles-board.ts';

/** The default components' CSS, for a host that injects styles itself (a shadow root, say). */
export const defaultStyles: string = `/* @eachform/react default components. */

.eachform-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.eachform-stack--none {
  gap: 0;
}

.eachform-stack--sm {
  gap: 6px;
}

.eachform-stack--lg {
  gap: 20px;
}

/* A region row (ADR-0031): equal cells side by side, stacked when there is no room. */
.eachform-columns {
  display: grid;
  gap: 20px;
  grid-template-columns: minmax(0, 1fr);
  align-items: start;
}

.eachform-columns > * {
  min-width: 0;
}

@media (min-width: 56rem) {
  .eachform-columns--2 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .eachform-columns--3 {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}

.eachform-text {
  margin: 0;
  color: var(--eachform-color-ink, #1d2433);
  overflow-wrap: anywhere;
}

.eachform-text--muted {
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.875em;
}

.eachform-badge {
  display: inline-flex;
  align-items: center;
  width: fit-content;
  padding: 1px 9px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--eachform-badge, #5a6478) 13%, transparent);
  color: color-mix(in srgb, var(--eachform-badge, #5a6478) 82%, var(--eachform-color-ink, #1d2433));
  font-size: 0.8125em;
  font-weight: 600;
  line-height: 1.6;
  white-space: nowrap;
}

.eachform-badge:empty {
  display: none;
}

.eachform-badge--success {
  --eachform-badge: var(--eachform-color-success, #1f7a4d);
}

.eachform-badge--warning {
  --eachform-badge: var(--eachform-color-warning, #9a5800);
}

.eachform-badge--danger {
  --eachform-badge: var(--eachform-color-danger, #b42318);
}

.eachform-badge--info {
  --eachform-badge: var(--eachform-color-info, #2b4acb);
}

.eachform-alert {
  padding: 10px 14px;
  border-radius: var(--eachform-radius, 8px);
  background: color-mix(in srgb, var(--eachform-alert, #5a6478) 9%, transparent);
  box-shadow: inset 3px 0 0 var(--eachform-alert, #5a6478);
}

.eachform-alert p {
  margin: 0;
}

.eachform-alert--success {
  --eachform-alert: var(--eachform-color-success, #1f7a4d);
}

.eachform-alert--warning {
  --eachform-alert: var(--eachform-color-warning, #9a5800);
}

.eachform-alert--danger {
  --eachform-alert: var(--eachform-color-danger, #b42318);
}

.eachform-alert--info {
  --eachform-alert: var(--eachform-color-info, #2b4acb);
}

.eachform-alert__title + .eachform-alert__body {
  margin-top: 2px;
}

/* Key-value: label and value side by side, one row per pair. */
.eachform-key-value {
  display: grid;
  grid-template-columns: minmax(8em, max-content) minmax(0, 1fr);
  gap: 6px 20px;
  margin: 0;
}

.eachform-key-value__item {
  display: contents;
}

.eachform-key-value dt {
  color: var(--eachform-color-muted, #5a6478);
}

.eachform-key-value dd {
  margin: 0;
  color: var(--eachform-color-ink, #1d2433);
  overflow-wrap: anywhere;
}

/* Lists: rows, not bullets. A row's links are its actions, at the end of the row. */
.eachform-list {
  container-type: inline-size;
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--eachform-color-line, #dde2ea);
  border-radius: var(--eachform-radius, 8px);
  background: var(--eachform-color-surface, #ffffff);
}

.eachform-list__item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 20px;
  margin: 0;
  padding: 12px 14px;
}

.eachform-list__item + .eachform-list__item {
  border-top: 1px solid var(--eachform-color-line, #dde2ea);
}

.eachform-list__item--actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
}

.eachform-list__content {
  min-width: 0;
}

.eachform-list__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}

/* Narrow lists (a drawer, a phone): the actions go under what the row shows. */
@container (max-width: 420px) {
  .eachform-list__item--actions {
    grid-template-columns: minmax(0, 1fr);
  }

  .eachform-list__actions {
    justify-content: flex-start;
  }
}

/* Inside a row, a stack lays out across, and pairs read as compact columns. */
.eachform-list__item > .eachform-stack,
.eachform-list__content > .eachform-stack {
  flex: 1 1 auto;
  flex-flow: row wrap;
  align-items: center;
  gap: 8px 24px;
}

.eachform-list__item .eachform-key-value {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 24px;
}

.eachform-list__item .eachform-key-value__item {
  display: flex;
  flex-direction: column;
}

.eachform-list__item .eachform-key-value dt {
  font-size: 0.75em;
}

.eachform-list-empty {
  margin: 0;
  padding: 18px 14px;
  border: 1px dashed var(--eachform-color-line, #dde2ea);
  border-radius: var(--eachform-radius, 8px);
  color: var(--eachform-color-muted, #5a6478);
  text-align: center;
}

/* Links are actions: a row's "open" button, or text where the host has no page URLs. */
.eachform-link {
  color: var(--eachform-color-accent, #2b4acb);
  font-weight: 550;
}

button.eachform-link,
a.eachform-link {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 0 12px;
  border: 1px solid var(--eachform-color-line, #dde2ea);
  border-radius: var(--eachform-radius, 8px);
  background: var(--eachform-color-surface, #ffffff);
  font: inherit;
  font-size: 0.875em;
  font-weight: 550;
  text-decoration: none;
  cursor: pointer;
}

button.eachform-link:hover,
a.eachform-link:hover {
  border-color: var(--eachform-color-accent, #2b4acb);
}

/* Forms: a label over each control, errors under it. */
.eachform-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-width: 36em;
}

.eachform-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.eachform-field > label {
  color: var(--eachform-color-ink, #1d2433);
  font-size: 0.875em;
  font-weight: 600;
}

.eachform-field input:not([type='checkbox']),
.eachform-field select,
.eachform-field textarea {
  box-sizing: border-box;
  max-width: 100%;
  min-height: 36px;
  padding: 6px 10px;
  border: 1px solid color-mix(in srgb, var(--eachform-color-muted, #5a6478) 45%, transparent);
  border-radius: var(--eachform-radius, 8px);
  background: var(--eachform-color-surface, #ffffff);
  color: var(--eachform-color-ink, #1d2433);
  font: inherit;
}

.eachform-field [aria-invalid='true'] {
  border-color: var(--eachform-color-danger, #b42318);
}

.eachform-field--checkbox {
  flex-flow: row wrap;
  align-items: center;
  gap: 8px;
}

.eachform-field--checkbox > label {
  font-weight: 500;
}

.eachform-field--checkbox input {
  width: 18px;
  height: 18px;
  margin: 0;
  accent-color: var(--eachform-color-accent, #2b4acb);
}

.eachform-field__error {
  flex-basis: 100%;
  margin: 0;
  color: var(--eachform-color-danger, #b42318);
  font-size: 0.8125em;
}

.eachform-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: fit-content;
  min-height: 36px;
  padding: 0 14px;
  border: 1px solid color-mix(in srgb, var(--eachform-color-muted, #5a6478) 45%, transparent);
  border-radius: var(--eachform-radius, 8px);
  background: var(--eachform-color-surface, #ffffff);
  color: var(--eachform-color-ink, #1d2433);
  font: inherit;
  font-size: 0.875em;
  font-weight: 600;
  cursor: pointer;
}

.eachform-button--submit {
  border-color: var(--eachform-color-accent, #2b4acb);
  background: var(--eachform-color-accent, #2b4acb);
  color: var(--eachform-color-accent-ink, #ffffff);
}

.eachform-button[aria-disabled='true'] {
  opacity: 0.6;
  cursor: progress;
}

.eachform-stack :focus-visible,
.eachform-form :focus-visible,
.eachform-confirm :focus-visible {
  outline: 2px solid var(--eachform-color-accent, #2b4acb);
  outline-offset: 2px;
}

.eachform-confirm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--eachform-radius, 8px);
  background: color-mix(in srgb, var(--eachform-color-warning, #9a5800) 10%, transparent);
}

.eachform-confirm p {
  flex-basis: 100%;
  margin: 0;
}

.eachform-submit-status p {
  margin: 0;
  font-size: 0.875em;
}

.eachform-submit-status--success {
  color: var(--eachform-color-success, #1f7a4d);
}

.eachform-submit-status--error,
.eachform-submit-status--conflict {
  color: var(--eachform-color-danger, #b42318);
}

.eachform-submit-status:empty {
  display: none;
}

.eachform-panel-fallback {
  margin: 0;
  padding: 12px 14px;
  border: 1px dashed var(--eachform-color-line, #dde2ea);
  border-radius: var(--eachform-radius, 8px);
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.875em;
}

/* A draft shown in place of a page (Studio's preview in place): a marker edge and a ribbon. */
.eachform-draft {
  --eachform-draft: var(--eachform-color-marker, #f2c14e);
  position: relative;
  border: 1.5px dashed var(--eachform-draft);
  border-radius: var(--eachform-radius, 8px);
}

.eachform-draft__ribbon {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 12px;
  padding: 6px 12px;
  border-radius: calc(var(--eachform-radius, 8px) - 2px) calc(var(--eachform-radius, 8px) - 2px) 0 0;
  background: var(--eachform-draft);
  color: #2a2006;
  font-size: 0.8125em;
  line-height: 1.5;
}

.eachform-draft__title {
  font-weight: 700;
}

.eachform-draft__label {
  font-weight: 600;
}

.eachform-draft__note {
  margin-left: auto;
}

.eachform-draft__page {
  padding: 12px;
}

.eachform-loading {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 0;
}

.eachform-loading span {
  height: 12px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--eachform-color-muted, #5a6478) 14%, transparent);
  animation: eachform-shimmer 1.4s ease-in-out infinite;
}

.eachform-loading span:nth-child(2) {
  width: 70%;
}

.eachform-loading span:nth-child(3) {
  width: 45%;
}

@keyframes eachform-shimmer {
  50% {
    opacity: 0.45;
  }
}

@media (prefers-reduced-motion: reduce) {
  .eachform-loading span {
    animation: none;
  }
}
${kindStyles}
${formRuleStyles}

${summaryStyles}

${boardStyles}

${pageStyles}`;
