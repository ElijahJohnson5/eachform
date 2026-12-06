'use client';

// FieldOps style for a feature page's board (ADR-0038). The SDK's default board already does what
// a board must (pointer drag with a grip, the keyboard pick-up-and-drop, the "Move to…" menu with
// reasons, announcements and the optimistic move that rolls back), so FieldOps keeps it and gives
// it the app's look: its slate ink and hairlines, white cards, blue accent and the app's radius.
// Only the board's own rules are loaded (`boardStyles`), hoisted once into the document head.
import { DefaultBoard } from '@eachform/react';
import type { BoardProps } from '@eachform/react';
import { boardStyles } from '@eachform/react/styles';
import type { CSSProperties } from 'react';

/** Tailwind's slate and blue, as the board's custom properties. */
const FIELDOPS_TOKENS: CSSProperties & Readonly<Record<`--${string}`, string>> = {
  '--eachform-font': 'inherit',
  '--eachform-color-ink': '#0f172a',
  '--eachform-color-muted': '#475569',
  '--eachform-color-line': '#e2e8f0',
  '--eachform-color-surface': '#ffffff',
  '--eachform-color-accent': '#2563eb',
  '--eachform-color-accent-ink': '#ffffff',
  '--eachform-color-danger': '#b91c1c',
  '--eachform-radius': '6px',
};

export function FieldOpsBoard(props: BoardProps) {
  return (
    <div style={FIELDOPS_TOKENS} className="text-sm">
      <style href="eachform-board-styles" precedence="medium">
        {boardStyles}
      </style>
      <DefaultBoard {...props} />
    </div>
  );
}
