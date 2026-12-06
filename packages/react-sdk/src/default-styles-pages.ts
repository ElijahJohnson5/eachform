// Styles of the default page-level components (ADR-0039), part of `defaultStyles`: breadcrumbs
// as a quiet line of links over the page title, and the after-save notice as one ruled line in
// the success colour. Only the host's custom properties set colour.

/** The `eachform-breadcrumbs` and `eachform-notice` rules. */
export const pageStyles = `/* Breadcrumbs: the pages above this one, then this one. */
.eachform-breadcrumbs ol {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0;
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: 0.875rem;
  color: var(--eachform-color-muted, #5a6478);
}

.eachform-breadcrumbs li + li::before {
  content: '/';
  padding-inline: 0.4em;
  color: var(--eachform-color-line, #b8c0cc);
}

.eachform-breadcrumbs a {
  color: var(--eachform-color-accent, #2b4acb);
  text-decoration: none;
  text-underline-offset: 0.2em;
}

.eachform-breadcrumbs a:hover {
  text-decoration: underline;
}

.eachform-breadcrumbs a:focus-visible {
  outline: 2px solid var(--eachform-color-accent, #2b4acb);
  outline-offset: 2px;
  border-radius: 2px;
}

/* The notice a page shows once after a save elsewhere returned to it. */
.eachform-page-notice:empty {
  display: none;
}

.eachform-page-notice {
  margin-block-end: 16px;
}

.eachform-notice {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--eachform-color-success, #1f7a4d) 35%, transparent);
  border-inline-start-width: 4px;
  border-radius: var(--eachform-radius, 8px);
  background: color-mix(in srgb, var(--eachform-color-success, #1f7a4d) 7%, var(--eachform-color-surface, #ffffff));
  color: var(--eachform-color-ink, #1d2433);
}

.eachform-notice__mark {
  flex: none;
  width: 16px;
  height: 16px;
  color: var(--eachform-color-success, #1f7a4d);
}

.eachform-notice__text {
  flex: 1;
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
}

.eachform-notice__dismiss {
  flex: none;
  padding: 4px 8px;
  border: 0;
  border-radius: 4px;
  background: none;
  color: var(--eachform-color-muted, #5a6478);
  font: inherit;
  font-size: 0.875rem;
  cursor: pointer;
}

.eachform-notice__dismiss:hover {
  color: var(--eachform-color-ink, #1d2433);
  text-decoration: underline;
}

.eachform-notice__dismiss:focus-visible {
  outline: 2px solid var(--eachform-color-accent, #2b4acb);
  outline-offset: 1px;
}
`;
