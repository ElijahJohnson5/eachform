// Default page-level components (ADR-0039): breadcrumbs and the after-save notice. Styled by
// `default-styles-pages.ts` through the same custom properties as the other defaults.

import type { ReactNode } from 'react';

import type { BreadcrumbsProps, NoticeProps } from './page-props.ts';

/** A plain trail: "Equipment / Check out equipment", the current page as text. */
export function DefaultBreadcrumbs({ items }: BreadcrumbsProps): ReactNode {
  return (
    <nav aria-label="Breadcrumb" className="eachform-breadcrumbs">
      <ol>
        {items.map((item, index) => (
          // A trail has no identity beyond its order.
          // oxlint-disable-next-line react/no-array-index-key
          <li key={index}>
            {item.current || item.href === undefined ? (
              <span aria-current={item.current ? 'page' : undefined} dir="auto">
                {item.label}
              </span>
            ) : (
              <a href={item.href} dir="auto">
                {item.label}
              </a>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

/** A quiet confirmation with a dismiss button; it stays until dismissed or the page changes. */
export function DefaultNotice({ children, onDismiss }: NoticeProps): ReactNode {
  return (
    <div className="eachform-notice">
      <svg className="eachform-notice__mark" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>
      <p className="eachform-notice__text" dir="auto">
        {children}
      </p>
      <button type="button" className="eachform-notice__dismiss" onClick={onDismiss}>
        Dismiss
      </button>
    </div>
  );
}
