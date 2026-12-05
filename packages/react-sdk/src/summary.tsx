// The default `Summary` component (ADR-0036): a strip of labelled numbers over ranked bars, in
// the `eachform-summary` styles (`default-styles-summary.ts`). Hosts replace it through
// `components.Summary`; the props contract is `SummaryProps`.

import { useId } from 'react';
import type { ReactNode } from 'react';

import type { SummaryGroupProps, SummaryProps, SummaryTileProps } from './component-props.ts';

/** Under a truncated summary. */
export const SUMMARY_TRUNCATED_NOTE =
  'Too many records to count them all, so numbers marked + are minimums.';
/** In a breakdown with no records. */
export const SUMMARY_EMPTY = 'No records yet';

/**
 * A number: `display` for the eye, `exact` for screen readers ("At least 1,000" for "1,000+"),
 * and as a tooltip when the display is shortened ("$4.2M").
 */
function Figure({
  display,
  exact,
}: {
  readonly display: string;
  readonly exact: string;
}): ReactNode {
  if (display === exact) return display;
  return (
    <>
      <span aria-hidden="true" title={exact}>
        {display}
      </span>
      <span className="eachform-summary__sr">{exact}</span>
    </>
  );
}

function Tile({ tile }: { readonly tile: SummaryTileProps }): ReactNode {
  return (
    <div className="eachform-summary__tile">
      <dt className="eachform-summary__label" dir="auto">
        {tile.label}
      </dt>
      <dd className="eachform-summary__value">
        <Figure display={tile.display} exact={tile.exact} />
      </dd>
      {tile.link === undefined ? null : <dd className="eachform-summary__link">{tile.link}</dd>}
    </div>
  );
}

function Group({ group }: { readonly group: SummaryGroupProps }): ReactNode {
  const id = useId();
  const empty = group.rows.length === 0 && group.others === null;
  return (
    <div className="eachform-summary__group">
      <div className="eachform-summary__heading">
        <p id={id} className="eachform-summary__title" dir="auto">
          {group.label}
        </p>
        {empty ? null : (
          <p className="eachform-summary__total">
            <span className="eachform-summary__sr">Total: </span>
            <Figure display={group.display} exact={group.exact} />
          </p>
        )}
      </div>
      {empty ? (
        <p className="eachform-summary__empty">{SUMMARY_EMPTY}</p>
      ) : (
        <ol className="eachform-summary__rows" aria-labelledby={id}>
          {group.rows.map((row, index) => (
            // Rows have no identity beyond their rank; keys may repeat across types.
            // oxlint-disable-next-line react/no-array-index-key
            <li key={index} className="eachform-summary__row">
              <span className="eachform-summary__row-label" dir="auto">
                {row.label}
              </span>
              <span className="eachform-summary__bar" aria-hidden="true">
                <span
                  className="eachform-summary__fill"
                  style={{ inlineSize: `${(row.scale * 100).toFixed(2)}%` }}
                />
              </span>
              <span className="eachform-summary__row-value">
                <Figure display={row.display} exact={row.exact} />
              </span>
            </li>
          ))}
          {group.others === null ? null : (
            <li className="eachform-summary__row eachform-summary__row--others">
              <span className="eachform-summary__row-label">{group.others.groups} more</span>
              <span className="eachform-summary__row-value">
                <Figure display={group.others.display} exact={group.others.exact} />
              </span>
            </li>
          )}
        </ol>
      )}
    </div>
  );
}

/**
 * Tiles are a description list (label, then value: screen readers read the pair together),
 * breakdowns ordered lists labelled by their title, each row's text first and its bar hidden
 * from assistive technology. A truncated summary says its numbers are minimums.
 */
export function DefaultSummary({ tiles, groups, truncated }: SummaryProps): ReactNode {
  return (
    <div className="eachform-summary">
      {tiles.length === 0 ? null : (
        <dl className="eachform-summary__tiles">
          {tiles.map((tile, index) => (
            // oxlint-disable-next-line react/no-array-index-key
            <Tile key={index} tile={tile} />
          ))}
        </dl>
      )}
      {groups.length === 0 ? null : (
        <div className="eachform-summary__groups">
          {groups.map((group, index) => (
            // oxlint-disable-next-line react/no-array-index-key
            <Group key={index} group={group} />
          ))}
        </div>
      )}
      {truncated ? <p className="eachform-summary__note">{SUMMARY_TRUNCATED_NOTE}</p> : null}
    </div>
  );
}
