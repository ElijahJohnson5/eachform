'use client';

import type { ColumnsProps, HostComponents, StackProps } from '@eachform/react';
// FieldOps layout for the job page's replaceable region (ADR-0031): rows keep the job page's own
// 1.5 rem rhythm between cards, and a row of several cells puts them side by side, at equal
// height, from the md breakpoint, stacked on a phone. Cells are size containers, so a card
// inside lays itself out for its cell's width. A client module, so the job page (a server
// component) can pass it.
import { Children } from 'react';

import { fieldOpsComponents } from './eachform-components.tsx';

const COLUMNS = { 1: '', 2: 'md:grid-cols-2', 3: 'md:grid-cols-3' } as const;
const GAPS = { sm: 'gap-2', md: 'gap-3', lg: 'gap-6' } as const;

function columns(cells: number): string {
  return cells === 2 || cells === 3 ? COLUMNS[cells] : COLUMNS[1];
}

export const fieldOpsRegionComponents: Partial<HostComponents> = {
  ...fieldOpsComponents,
  Stack: ({ gap, children }: StackProps) => (
    <div className={`grid min-w-0 ${GAPS[gap]}`}>{children}</div>
  ),
  Columns: ({ cells, children }: ColumnsProps) => (
    <div className={`grid gap-6 ${columns(cells)}`} data-region-row={cells}>
      {Children.map(children, (cell) => (
        <div className="@container min-w-0 [&>*]:h-full">{cell}</div>
      ))}
    </div>
  ),
};
