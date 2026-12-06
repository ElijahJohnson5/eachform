'use client';

// Feature pages' URLs and our router (ADR-0039): links and breadcrumbs point at
// /custom/<parent>/<page>, and a form that returns to its page after a save goes there with the
// client-side router (the saved form also refreshes server components, so the page shows the
// new record).

import { EachformPageRoutes } from '@eachform/react';
import type { PageNavigate } from '@eachform/react';
import { useRouter } from 'next/navigation';
import { useCallback } from 'react';
import type { ReactNode } from 'react';

import { customPageHref } from './custom-page-href.ts';

export function FieldOpsPageRoutes({ children }: { readonly children: ReactNode }): ReactNode {
  const router = useRouter();
  const navigate = useCallback<PageNavigate>((href) => router.push(href), [router]);
  return (
    <EachformPageRoutes href={customPageHref} navigate={navigate}>
      {children}
    </EachformPageRoutes>
  );
}
