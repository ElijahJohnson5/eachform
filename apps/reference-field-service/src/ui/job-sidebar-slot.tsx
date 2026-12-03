'use client';

import { AdaptiveProvider, createBrowserClient, FeatureSlot } from '@adaptive/react';

import { fieldOpsComponents } from './adaptive-components.tsx';

// Once per page load: talks only to our own /api/adaptive/slots route, with the session cookie.
const adaptiveClient = createBrowserClient();

/**
 * Feature panels installed for the organization in the job sidebar. Renders nothing when there
 * are none (or the slot fails); each panel gets the app's card style.
 */
export function JobSidebarSlot({ jobId }: { jobId: string }) {
  return (
    <AdaptiveProvider client={adaptiveClient} components={fieldOpsComponents}>
      <div className="space-y-6 *:rounded-lg *:border *:border-slate-200 *:bg-white *:p-5">
        <FeatureSlot name="job.details.sidebar" context={{ jobId }} />
      </div>
    </AdaptiveProvider>
  );
}
