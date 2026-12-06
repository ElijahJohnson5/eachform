'use client';

// FieldOps layout for a reshaped region (E6-x experiment): rows keep the job page's own 1.5 rem
// rhythm between cards, and a row of several cells puts them side by side, at equal height,
// from the md breakpoint, stacked on a phone. Cells are size containers, so a card inside lays
// itself out for its cell's width. A client module, so the job page (a server component) can
// pass it.
import type {
  RegionCellProps,
  RegionComponents,
  RegionRowProps,
} from '@eachform/react/regions-experimental';

const COLUMNS = { 1: '', 2: 'md:grid-cols-2', 3: 'md:grid-cols-3' } as const;

function columns(cells: number): string {
  return cells === 2 || cells === 3 ? COLUMNS[cells] : COLUMNS[1];
}

export const fieldOpsRegionComponents: Partial<RegionComponents> = {
  Row: ({ cells, children }: RegionRowProps) => (
    <div className={`grid gap-6 ${columns(cells)}`}>{children}</div>
  ),
  Cell: ({ kind, name, children }: RegionCellProps) => (
    <div className="@container min-w-0 [&>*]:h-full" data-region-cell={`${kind}:${name}`}>
      {children}
    </div>
  ),
};
