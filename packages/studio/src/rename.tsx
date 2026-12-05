'use client';

// The Editor's title, and for a feature of the organization's own (ADR-0030) a way to rename it.
// Only the name changes: the feature's id, builds, records and installation stay as they are, and
// the control plane decides what a name may be.

import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { isRecord, problemText, studioRequest } from './request.ts';
import { useStudioSession } from './session.tsx';
import { Icon } from './ui.tsx';

const MAX_NAME = 80;

function readRenamed(value: unknown): string | undefined {
  return isRecord(value) && typeof value['name'] === 'string' ? value['name'] : undefined;
}

export function FeatureTitle({
  feature,
  name,
  own,
}: {
  /** The feature's id, or `null` while a new feature is being started. */
  readonly feature: string | null;
  readonly name: string;
  /** Whether it is the organization's own feature (only those can be renamed). */
  readonly own: boolean;
}): ReactNode {
  const { client, refresh, fail } = useStudioSession();
  const inputId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (!editing || feature === null) {
    return (
      <div className="ef-editor__title">
        <h2 className="ef-editor__name" data-screen-heading tabIndex={-1}>
          {name}
        </h2>
        {own && feature !== null ? (
          <button
            type="button"
            className="ef-icon-button ef-editor__rename"
            aria-label={`Rename ${name}`}
            onClick={() => {
              setDraft(name);
              setProblem(null);
              setEditing(true);
            }}
          >
            <Icon name="pencil" />
          </button>
        ) : null}
      </div>
    );
  }

  const save = async () => {
    const next = draft.trim();
    if (next === '' || next === name) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setProblem(null);
    try {
      await studioRequest(client, `features/${feature}/name`, 'POST', readRenamed, {
        body: { name: next },
      });
      await refresh();
      setEditing(false);
    } catch (error) {
      fail(error);
      setProblem(problemText(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      className="ef-rename"
      data-testid="feature-rename"
      onSubmit={(event) => {
        event.preventDefault();
        if (!saving) void save();
      }}
    >
      <label htmlFor={inputId} className="ef-visually-hidden">
        Name
      </label>
      <input
        id={inputId}
        className="ef-input ef-rename__input"
        maxLength={MAX_NAME}
        value={draft}
        autoFocus
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') setEditing(false);
        }}
      />
      <button type="submit" className="ef-button ef-button--primary" aria-disabled={saving}>
        {saving ? 'Saving…' : 'Save name'}
      </button>
      <button
        type="button"
        className="ef-button ef-button--quiet"
        onClick={() => setEditing(false)}
      >
        Cancel
      </button>
      {problem ? (
        <p className="ef-rename__problem" role="alert">
          {problem}
        </p>
      ) : null}
    </form>
  );
}
