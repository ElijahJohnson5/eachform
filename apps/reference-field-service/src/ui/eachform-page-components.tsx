'use client';

// FieldOps styles for a feature page's frame (ADR-0039): the breadcrumbs of a child page, the
// same "Jobs / job_123" trail as our own job pages, and the confirmation a page shows once after
// a form returned to it ("Checked out Torque wrench").

import type { BreadcrumbsProps, HostComponents, NoticeProps } from '@eachform/react';
import NextLink from 'next/link';

function Breadcrumbs({ items }: BreadcrumbsProps) {
  return (
    <nav aria-label="Breadcrumb" className="text-sm">
      <ol className="flex flex-wrap items-center">
        {items.map((item, index) => (
          // A trail has no identity beyond its order.
          // oxlint-disable-next-line react/no-array-index-key
          <li key={index} className="flex items-center">
            {index > 0 ? (
              <span aria-hidden="true" className="px-1.5 text-slate-400">
                /
              </span>
            ) : null}
            {item.current || item.href === undefined ? (
              <span
                aria-current={item.current ? 'page' : undefined}
                className="text-slate-600"
                dir="auto"
              >
                {item.label}
              </span>
            ) : (
              <NextLink href={item.href} className="text-blue-800 hover:underline" dir="auto">
                {item.label}
              </NextLink>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function Notice({ children, onDismiss }: NoticeProps) {
  return (
    <div className="mb-4 flex items-start gap-3 rounded-md border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
      <svg viewBox="0 0 16 16" aria-hidden="true" className="mt-0.5 size-4 shrink-0">
        <path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>
      <p className="flex-1 font-medium" dir="auto">
        {children}
      </p>
      <button
        type="button"
        onClick={onDismiss}
        className="rounded px-1 text-emerald-800 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-emerald-700"
      >
        Dismiss
      </button>
    </div>
  );
}

export const fieldOpsPageComponents: Pick<HostComponents, 'Breadcrumbs' | 'Notice'> = {
  Breadcrumbs,
  Notice,
};
