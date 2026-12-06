// Styles of the default `Board` (ADR-0038), part of `defaultStyles`. Lanes are quiet tinted
// wells, cards plain surfaces with a hairline; the one loud moment is a move in progress, when
// the lanes a card may go to are outlined in the accent and the others step back with the reason.
// Only the host's custom properties set colour, so a dark theme that sets them needs nothing else.

/** The `eachform-board` rules. */
export const boardStyles = `/* Boards: lanes of cards; moves by grip, keyboard or menu. */
.eachform-board {
  --eachform-board-well: color-mix(in srgb, var(--eachform-color-muted, #5a6478) 8%, var(--eachform-color-surface, #ffffff));
  --eachform-board-shadow: color-mix(in srgb, var(--eachform-color-ink, #1d2433) 18%, transparent);
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.eachform-board__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

/* Positioned, so the visually hidden text in a lane scrolled out of view stays clipped by the
   lanes instead of widening the page. */
.eachform-board__lanes {
  position: relative;
  display: flex;
  gap: 12px;
  align-items: flex-start;
  overflow-x: auto;
  overscroll-behavior-x: contain;
  scroll-snap-type: x proximity;
  scroll-padding-inline: 2px;
  padding: 2px 2px 8px;
}

.eachform-board__lane {
  display: flex;
  box-sizing: border-box;
  flex: 1 0 15.5rem;
  flex-direction: column;
  gap: 8px;
  min-width: 15.5rem;
  max-width: 22rem;
  padding: 10px;
  border-radius: calc(var(--eachform-radius, 8px) + 2px);
  background: var(--eachform-board-well);
  scroll-snap-align: start;
  transition: opacity 120ms ease, background-color 120ms ease;
}

/* On a phone, one lane fills most of the width and the next one peeks in. */
@container (max-width: 34rem) {
  .eachform-board__lane {
    flex-basis: 84%;
    min-width: 84%;
  }
}

.eachform-board__lane-head {
  display: flex;
  gap: 8px;
  align-items: baseline;
  justify-content: space-between;
  padding: 2px 4px 0;
}

.eachform-board__lane-title {
  margin: 0;
  color: var(--eachform-color-ink, #1d2433);
  font-size: 0.875em;
  font-weight: 650;
  overflow-wrap: anywhere;
}

.eachform-board__count {
  min-width: 1.5em;
  padding: 0 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--eachform-color-muted, #5a6478) 14%, transparent);
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.75em;
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  line-height: 1.6;
  text-align: center;
}

.eachform-board__cards {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.eachform-board__empty {
  margin: 0;
  padding: 14px 8px;
  border: 1px dashed color-mix(in srgb, var(--eachform-color-muted, #5a6478) 30%, transparent);
  border-radius: var(--eachform-radius, 8px);
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.8125em;
  text-align: center;
}

.eachform-board__card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--eachform-color-line, #dde2ea);
  border-radius: calc(var(--eachform-radius, 8px) - 2px);
  background: var(--eachform-color-surface, #ffffff);
  color: var(--eachform-color-ink, #1d2433);
}

.eachform-board__card-head {
  display: flex;
  gap: 6px;
  align-items: flex-start;
}

.eachform-board__title {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-weight: 600;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.eachform-board__grip {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  margin: -2px 0 0 -6px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: color-mix(in srgb, var(--eachform-color-muted, #5a6478) 75%, transparent);
  cursor: grab;
  touch-action: none;
  fill: currentColor;
}

.eachform-board__grip:hover {
  background: color-mix(in srgb, var(--eachform-color-muted, #5a6478) 12%, transparent);
  color: var(--eachform-color-ink, #1d2433);
}

.eachform-board__grip:disabled {
  cursor: progress;
}

.eachform-board__grip:focus-visible,
.eachform-board__menu-button:focus-visible,
.eachform-board__menu-item:focus-visible,
.eachform-board__more:focus-visible {
  outline: 2px solid var(--eachform-color-accent, #2b4acb);
  outline-offset: 1px;
}

.eachform-board__fields {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 2px 10px;
  margin: 0;
  font-size: 0.8125em;
}

.eachform-board__field {
  display: contents;
}

.eachform-board__field dt {
  color: var(--eachform-color-muted, #5a6478);
}

.eachform-board__field dd {
  margin: 0;
  overflow-wrap: anywhere;
}

.eachform-board__unset {
  color: var(--eachform-color-muted, #5a6478);
}

.eachform-board__field a {
  color: var(--eachform-color-accent, #2b4acb);
}

.eachform-board__card-foot {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  align-items: center;
  justify-content: space-between;
  padding-top: 2px;
  font-size: 0.8125em;
}

.eachform-board__links {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  min-width: 0;
}

.eachform-board__menu {
  position: relative;
  margin-left: auto;
}

.eachform-board__menu-button {
  padding: 3px 8px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--eachform-color-accent, #2b4acb);
  font: inherit;
  font-weight: 600;
  cursor: pointer;
}

.eachform-board__menu-button:hover,
.eachform-board__menu-button[aria-expanded='true'] {
  border-color: var(--eachform-color-line, #dde2ea);
  background: color-mix(in srgb, var(--eachform-color-accent, #2b4acb) 7%, transparent);
}

.eachform-board__menu-button:disabled {
  color: var(--eachform-color-muted, #5a6478);
  cursor: progress;
}

.eachform-board__menu-list {
  position: absolute;
  z-index: 20;
  top: calc(100% + 4px);
  right: 0;
  display: flex;
  box-sizing: border-box;
  flex-direction: column;
  gap: 2px;
  width: max-content;
  min-width: 12rem;
  max-width: min(18rem, 80vw);
  margin: 0;
  padding: 4px;
  border: 1px solid var(--eachform-color-line, #dde2ea);
  border-radius: var(--eachform-radius, 8px);
  background: var(--eachform-color-surface, #ffffff);
  box-shadow: 0 8px 24px -8px var(--eachform-board-shadow);
  list-style: none;
}

.eachform-board__menu-item {
  display: flex;
  box-sizing: border-box;
  flex-direction: column;
  gap: 1px;
  width: 100%;
  padding: 6px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--eachform-color-ink, #1d2433);
  font: inherit;
  text-align: start;
  cursor: pointer;
}

.eachform-board__menu-item:hover:not([aria-disabled='true']) {
  background: color-mix(in srgb, var(--eachform-color-accent, #2b4acb) 9%, transparent);
}

.eachform-board__menu-item[aria-disabled='true'] {
  color: var(--eachform-color-muted, #5a6478);
  cursor: not-allowed;
}

.eachform-board__menu-why {
  font-size: 0.875em;
  font-weight: 400;
}

.eachform-board__more {
  align-self: flex-start;
  padding: 2px 4px;
  border: 0;
  background: transparent;
  color: var(--eachform-color-accent, #2b4acb);
  font: inherit;
  font-size: 0.8125em;
  font-weight: 600;
  cursor: pointer;
}

.eachform-board__note {
  margin: 0;
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.8125em;
}

.eachform-board__status {
  margin: 0;
  color: var(--eachform-color-ink, #1d2433);
  font-size: 0.875em;
}

.eachform-board__status:empty {
  display: none;
}

.eachform-board__status[data-state='pending'] {
  color: var(--eachform-color-muted, #5a6478);
}

.eachform-board__status[data-state='error'] {
  padding: 8px 12px;
  border-radius: var(--eachform-radius, 8px);
  background: color-mix(in srgb, var(--eachform-color-danger, #b42318) 9%, transparent);
  box-shadow: inset 3px 0 0 var(--eachform-color-danger, #b42318);
  color: color-mix(in srgb, var(--eachform-color-danger, #b42318) 80%, var(--eachform-color-ink, #1d2433));
}

/* A move in progress: where the card may go, and where it may not. */
.eachform-board__hint {
  margin: 0;
  padding: 0 4px;
  color: var(--eachform-color-muted, #5a6478);
  font-size: 0.8125em;
}

.eachform-board__lane[data-drop='valid'] {
  outline: 1.5px dashed color-mix(in srgb, var(--eachform-color-accent, #2b4acb) 70%, transparent);
  outline-offset: -1.5px;
  background: color-mix(in srgb, var(--eachform-color-accent, #2b4acb) 5%, var(--eachform-board-well));
}

.eachform-board__lane[data-drop='valid'] .eachform-board__hint {
  color: var(--eachform-color-accent, #2b4acb);
  font-weight: 600;
}

.eachform-board__lane[data-drop='valid'][data-over] {
  outline: 2px solid var(--eachform-color-accent, #2b4acb);
  outline-offset: -2px;
  background: color-mix(in srgb, var(--eachform-color-accent, #2b4acb) 12%, var(--eachform-board-well));
}

.eachform-board__lane[data-drop='invalid'] {
  opacity: 0.55;
}

.eachform-board__lane[data-drop='invalid'][data-over] {
  outline: 1.5px solid color-mix(in srgb, var(--eachform-color-muted, #5a6478) 50%, transparent);
  outline-offset: -1.5px;
  opacity: 0.8;
}

.eachform-board__card[data-picked] {
  border-color: var(--eachform-color-accent, #2b4acb);
  box-shadow: 0 0 0 1px var(--eachform-color-accent, #2b4acb), 0 6px 16px -8px var(--eachform-board-shadow);
}

.eachform-board__card[data-dragging] {
  border-style: dashed;
  opacity: 0.4;
}

.eachform-board__card[data-pending] {
  border-color: color-mix(in srgb, var(--eachform-color-accent, #2b4acb) 45%, var(--eachform-color-line, #dde2ea));
}

.eachform-board__card[data-pending]::after {
  position: absolute;
  inset: auto 10px -1px;
  height: 2px;
  border-radius: 2px;
  background: var(--eachform-color-accent, #2b4acb);
  animation: eachform-board-pending 1.1s ease-in-out infinite;
  content: '';
}

@keyframes eachform-board-pending {
  50% {
    opacity: 0.25;
  }
}

.eachform-board__ghost {
  position: fixed;
  z-index: 1000;
  box-sizing: border-box;
  padding: 10px 12px;
  border: 1px solid var(--eachform-color-accent, #2b4acb);
  border-radius: calc(var(--eachform-radius, 8px) - 2px);
  background: var(--eachform-color-surface, #ffffff);
  box-shadow: 0 14px 28px -10px var(--eachform-board-shadow);
  color: var(--eachform-color-ink, #1d2433);
  pointer-events: none;
  transform: rotate(1.5deg);
}

.eachform-board[data-moving] {
  cursor: grabbing;
  user-select: none;
}

@media (prefers-reduced-motion: reduce) {
  .eachform-board__lane {
    transition: none;
  }

  .eachform-board__card[data-pending]::after {
    animation: none;
  }

  .eachform-board__ghost {
    transform: none;
  }
}`;
