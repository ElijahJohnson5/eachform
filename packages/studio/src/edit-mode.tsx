'use client';

// Edit mode (E3-b): the draft's pages, views and fields as an outline to change directly, without
// asking Studio. Every change is saved as its own step (and shows in the conversation, with Undo),
// so the preview below follows it. Nothing here publishes.

import { useCallback, useId, useState } from 'react';
import type { ReactNode } from 'react';

import { ViewFields } from './edit-fields.tsx';
import { InlineName } from './edit-inline.tsx';
import { audience, renamePage } from './edit-ops.ts';
import type { Batch } from './edit-ops.ts';
import { SummaryFields } from './edit-summary.tsx';
import type { DraftOutline, OutlinePage } from './types.ts';
import { Icon } from './ui.tsx';

/** Who can see a page, in a few words. */
export function audienceText(
  roles: readonly string[] | null,
  known: DraftOutline['roles'],
): string {
  if (roles === null || roles.length === 0) return 'Everyone who can open it';
  return roles.map((role) => known.find((item) => item.value === role)?.label ?? role).join(', ');
}

/** What a role may do, without repeating its name ("Supervisor: sees every job…" → "Sees every job…"). */
function roleHint(role: DraftOutline['roles'][number]): string {
  const text = role.description ?? '';
  const rest = text.startsWith(`${role.label}:`) ? text.slice(role.label.length + 1).trim() : text;
  if (rest === '' || rest === role.label) return '';
  return `${rest.charAt(0).toUpperCase()}${rest.slice(1)}`;
}

function AudiencePicker({
  page,
  roles,
  busy,
  onEdit,
}: {
  readonly page: OutlinePage;
  readonly roles: DraftOutline['roles'];
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
}): ReactNode {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [everyone, setEveryone] = useState(page.audience === null);
  const [chosen, setChosen] = useState<readonly string[]>(page.audience ?? []);
  const reset = () => {
    setEveryone(page.audience === null);
    setChosen(page.audience ?? []);
  };
  const save = () => {
    const next = everyone
      ? null
      : roles.flatMap((role) => (chosen.includes(role.value) ? [role.value] : []));
    setOpen(false);
    const same =
      next === null
        ? page.audience === null
        : page.audience !== null && next.join(',') === page.audience.join(',');
    if (!same) onEdit(audience(page, next));
  };
  return (
    <div className="ef-audience">
      <button
        type="button"
        className="ef-audience__toggle"
        aria-expanded={open}
        aria-controls={`${id}-panel`}
        aria-disabled={busy || undefined}
        onClick={() => {
          if (busy) return;
          reset();
          setOpen(!open);
        }}
      >
        <Icon name="people" />
        <span className="ef-audience__question">Who can see this?</span>
        <span className="ef-audience__answer">{audienceText(page.audience, roles)}</span>
      </button>
      {open ? (
        <fieldset
          id={`${id}-panel`}
          className="ef-audience__panel"
          onKeyDown={(event) => {
            if (event.key === 'Escape') setOpen(false);
          }}
        >
          <legend className="ef-visually-hidden">Who can see “{page.title}”</legend>
          <label className="ef-audience__option">
            <input
              type="radio"
              name={`${id}-who`}
              checked={everyone}
              onChange={() => setEveryone(true)}
            />
            Everyone who can open it
          </label>
          <label className="ef-audience__option">
            <input
              type="radio"
              name={`${id}-who`}
              checked={!everyone}
              onChange={() => setEveryone(false)}
            />
            Only these roles
          </label>
          <div className="ef-audience__roles" aria-label="Roles">
            {roles.map((role) => (
              <label key={role.value} className="ef-audience__role">
                <input
                  type="checkbox"
                  disabled={everyone}
                  checked={!everyone && chosen.includes(role.value)}
                  onChange={(event) =>
                    setChosen(
                      event.target.checked
                        ? [...chosen, role.value]
                        : chosen.filter((value) => value !== role.value),
                    )
                  }
                />
                <span className="ef-audience__role-text">
                  <span>{role.label}</span>
                  {roleHint(role) ? (
                    <span className="ef-audience__role-hint">{roleHint(role)}</span>
                  ) : null}
                </span>
              </label>
            ))}
          </div>
          <p className="ef-audience__note">
            Your app still checks access on every request; this only says who the page is for.
          </p>
          <div className="ef-audience__actions">
            <button
              type="button"
              className="ef-button ef-button--primary"
              disabled={busy || (!everyone && chosen.length === 0)}
              onClick={save}
            >
              Save
            </button>
            <button
              type="button"
              className="ef-button ef-button--quiet"
              onClick={() => setOpen(false)}
            >
              Cancel
            </button>
          </div>
        </fieldset>
      ) : null}
    </div>
  );
}

export function EditPanel({
  outline,
  busy,
  onEdit,
}: {
  readonly outline: DraftOutline;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
}): ReactNode {
  const [said, setSaid] = useState('');
  const announce = useCallback((text: string) => setSaid(text), []);
  return (
    <div className="ef-edit" data-testid="edit-panel" aria-busy={busy || undefined}>
      <p className="ef-edit__intro">
        Changes here are saved one at a time, and you can undo each one.
      </p>
      {outline.pages.map((page) => (
        <section key={page.id} className="ef-edit-page" aria-label={`Page “${page.title}”`}>
          <div className="ef-edit-page__head">
            <h4 className="ef-edit-page__title">
              <InlineName
                value={page.title}
                what={`page “${page.title}”`}
                disabled={busy}
                onRename={(title) => onEdit(renamePage(page, title))}
              />
            </h4>
            <AudiencePicker page={page} roles={outline.roles} busy={busy} onEdit={onEdit} />
          </div>
          {page.views.map((view) =>
            view.summary ? (
              <SummaryFields
                key={view.id}
                page={page}
                view={view}
                busy={busy}
                onEdit={onEdit}
                announce={announce}
              />
            ) : (
              <ViewFields
                key={view.id}
                page={page}
                view={view}
                kinds={outline}
                busy={busy}
                onEdit={onEdit}
                announce={announce}
              />
            ),
          )}
        </section>
      ))}
      <p className="ef-visually-hidden" aria-live="polite">
        {said}
      </p>
    </div>
  );
}
