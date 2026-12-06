'use client';

import type { ColumnsProps, HostComponents, PanelProps, StackProps } from '@eachform/react';
// FieldOps layout for the job page's replaceable region (ADR-0031): rows keep the job page's own
// 1.5 rem rhythm between cards, and a row of several cells puts them side by side, at equal
// height, from the md breakpoint, stacked on a phone. Cells are size containers, so a card
// inside lays itself out for its cell's width, and stretches to the row's height (through the
// SDK's `data-region-cell` marker, which has no box). A feature's content sits in the job page's
// own card, its title set like the cards' titles. A client module, so the job page (a server
// component) can pass it.
import { Children } from 'react';

import { fieldOpsComponents } from './eachform-components.tsx';

const COLUMNS = { 1: '', 2: 'md:grid-cols-2', 3: 'md:grid-cols-3' } as const;
const GAPS = { sm: 'gap-2', md: 'gap-3', lg: 'gap-6' } as const;
/** The job page's card, with a leading strong line set like `Card`'s title. */
const CARD =
  'rounded-lg border border-slate-200 bg-white p-5 [&>*>p.font-semibold:first-child]:text-sm [&>*>p.font-semibold:first-child]:tracking-wide [&>*>p.font-semibold:first-child]:text-slate-500 [&>*>p.font-semibold:first-child]:uppercase';

function columns(cells: number): string {
  return cells === 2 || cells === 3 ? COLUMNS[cells] : COLUMNS[1];
}

export const fieldOpsRegionComponents: Partial<HostComponents> = {
  ...fieldOpsComponents,
  Panel: ({ children }: PanelProps) => <div className={CARD}>{children}</div>,
  Stack: ({ gap, children }: StackProps) => (
    // A badge keeps its own width; rows, cards and text fill the column.
    <div className={`grid min-w-0 [&>span]:justify-self-start ${GAPS[gap]}`}>{children}</div>
  ),
  Columns: ({ cells, children }: ColumnsProps) => (
    <div className={`grid gap-6 ${columns(cells)}`} data-region-row={cells}>
      {Children.map(children, (cell) => (
        <div className="@container min-w-0 [&>*]:h-full [&>[data-region-cell]>*]:h-full">
          {cell}
        </div>
      ))}
    </div>
  ),
};
