'use client';

// FieldOps style for a feature page's summary (ADR-0036): one hairline-ruled strip of numbers,
// then ranked bars, in the app's slate and blue. The SDK hands over numbers already formatted
// (`display`, and `exact` for screen readers); nothing here formats or rounds.
import { SUMMARY_EMPTY, SUMMARY_TRUNCATED_NOTE } from '@eachform/react';
import type { SummaryGroupProps, SummaryProps, SummaryTileProps } from '@eachform/react';
import { useId } from 'react';

/** The short text for the eye and, when it differs, the exact text for screen readers. */
function Figure({ display, exact }: { readonly display: string; readonly exact: string }) {
  if (display === exact) return display;
  return (
    <>
      <span aria-hidden="true" title={exact}>
        {display}
      </span>
      <span className="sr-only">{exact}</span>
    </>
  );
}

function Tile({ tile }: { readonly tile: SummaryTileProps }) {
  return (
    // No min-w-0: a tile never shrinks below its value, so a narrow strip wraps instead of clipping.
    <div className="flex flex-[1_1_8rem] flex-col gap-0.5 bg-white px-4 py-3">
      <dt className="text-xs font-medium [overflow-wrap:anywhere] text-slate-500" dir="auto">
        {tile.label}
      </dt>
      <dd className="text-xl font-semibold tracking-tight whitespace-nowrap sm:text-2xl text-slate-900 tabular-nums">
        <Figure display={tile.display} exact={tile.exact} />
      </dd>
      {tile.link === undefined ? null : <dd className="mt-auto pt-1">{tile.link}</dd>}
    </div>
  );
}

function Group({ group }: { readonly group: SummaryGroupProps }) {
  const id = useId();
  const empty = group.rows.length === 0 && group.others === null;
  return (
    <div className="min-w-0 rounded-md border border-slate-200 px-4 py-3">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <p id={id} className="text-sm font-semibold text-slate-900" dir="auto">
          {group.label}
        </p>
        {empty ? null : (
          <p className="text-xs whitespace-nowrap text-slate-500 tabular-nums">
            <span className="sr-only">Total: </span>
            <Figure display={group.display} exact={group.exact} />
          </p>
        )}
      </div>
      {empty ? (
        <p className="text-sm text-slate-500">{SUMMARY_EMPTY}</p>
      ) : (
        // Rows share the list's columns (subgrid): every bar starts and ends at the same place.
        <ol
          className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 sm:grid-cols-[minmax(5rem,9rem)_minmax(0,1fr)_auto]"
          aria-labelledby={id}
        >
          {group.rows.map((row, index) => (
            <li
              // Rows have no identity beyond their rank.
              // oxlint-disable-next-line react/no-array-index-key
              key={index}
              className="col-span-full grid grid-cols-subgrid items-center gap-y-1 text-sm"
            >
              <span className="min-w-0 text-slate-700" dir="auto">
                {row.label}
              </span>
              <span
                className="col-span-2 row-start-2 h-2 rounded bg-slate-100 sm:col-span-1 sm:row-start-auto"
                aria-hidden="true"
              >
                <span
                  className="block h-full min-w-0.5 rounded bg-blue-600"
                  style={{ width: `${(row.scale * 100).toFixed(2)}%` }}
                />
              </span>
              <span className="col-start-2 row-start-1 text-right font-medium text-slate-900 tabular-nums sm:col-start-3">
                <Figure display={row.display} exact={row.exact} />
              </span>
            </li>
          ))}
          {group.others === null ? null : (
            <li className="col-span-full grid grid-cols-subgrid text-sm text-slate-500">
              <span>{group.others.groups} more</span>
              <span className="col-start-2 text-right tabular-nums sm:col-start-3">
                <Figure display={group.others.display} exact={group.others.exact} />
              </span>
            </li>
          )}
        </ol>
      )}
    </div>
  );
}

/** Tiles as a description list, breakdowns as ordered lists named by their title. */
export function FieldOpsSummary({ tiles, groups, truncated }: SummaryProps) {
  return (
    <div className="space-y-3">
      {tiles.length === 0 ? null : (
        <dl className="flex flex-wrap gap-px overflow-hidden rounded-md border border-slate-200 bg-slate-200">
          {tiles.map((tile, index) => (
            // oxlint-disable-next-line react/no-array-index-key
            <Tile key={index} tile={tile} />
          ))}
        </dl>
      )}
      {groups.length === 0 ? null : (
        <div className="grid gap-3 sm:grid-cols-[repeat(auto-fit,minmax(18rem,1fr))]">
          {groups.map((group, index) => (
            // oxlint-disable-next-line react/no-array-index-key
            <Group key={index} group={group} />
          ))}
        </div>
      )}
      {truncated ? <p className="text-xs text-slate-500">{SUMMARY_TRUNCATED_NOTE}</p> : null}
    </div>
  );
}
