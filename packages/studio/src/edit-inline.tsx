'use client';

// Small edit-mode controls: text renamed in place ("+ Field" is `add-field-form.tsx`).

import { useState } from 'react';
import type { ReactNode } from 'react';

import { Icon } from './ui.tsx';

const MAX_LABEL = 80;

/**
 * Text renamed where it is: a button shows it, Enter or leaving the box saves, Escape keeps it.
 * An unchanged or empty name saves nothing.
 */
export function InlineName({
  value,
  what,
  disabled,
  onRename,
  className = '',
  maxLength = MAX_LABEL,
}: {
  readonly value: string;
  /** What is renamed, for its accessible name ("field “Serial”"). */
  readonly what: string;
  readonly disabled: boolean;
  readonly onRename: (name: string) => void;
  readonly className?: string;
  /** Longest name it takes. */
  readonly maxLength?: number;
}): ReactNode {
  const [editing, setEditing] = useState<string | null>(null);
  const save = () => {
    const name = editing?.trim() ?? '';
    setEditing(null);
    if (name !== '' && name !== value) onRename(name);
  };
  if (editing !== null) {
    return (
      <input
        className={`ef-inline-name__input ${className}`}
        aria-label={`New name for ${what}`}
        value={editing}
        maxLength={maxLength}
        autoFocus
        onChange={(event) => setEditing(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            save();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            setEditing(null);
          }
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className={`ef-inline-name ${className}`}
      aria-label={`Rename ${what}`}
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (!disabled) setEditing(value);
      }}
    >
      <span className="ef-inline-name__text" dir="auto">
        {value}
      </span>
      <Icon name="pencil" />
    </button>
  );
}
