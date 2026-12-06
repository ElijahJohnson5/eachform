import type { EachformServer, InferValue } from '@eachform/server';
import { jsonSchema } from '@eachform/server';

import type { Actor } from './auth/actor.ts';
import { jobEvidenceAccess } from './jobs/evidence.ts';

// The main column of the job page as a replaceable region (ADR-0031). Our three cards are its
// blocks and, in this order, its default. An organization's admin may rearrange them in Studio
// (put the checklist first, hide the summary, show their own list beside a card); the layout is
// part of their signed feature, reviewed under their policy, and nothing here changes per
// organization. Each block is one of the job page's own cards (app/(app)/jobs/[id]/blocks.tsx),
// rendered by us with the region's context (the job id), which we re-resolve for the signed-in
// user like the page itself does. Hiding a card is presentation only: our checks still decide
// what each card shows.

/** Region name: the main column of /jobs/<id>. */
export const JOB_MAIN_REGION = 'job.details.main';

/** The region context and every block's props: a job reference, re-resolved by us. */
const JobRef = jsonSchema({
  type: 'object',
  additionalProperties: false,
  required: ['jobId'],
  properties: { jobId: { type: 'string', minLength: 1, maxLength: 128 } },
});

export type JobRegionContext = InferValue<typeof JobRef>;

/** The blocks, in the order the job page shows them by default. */
export const JOB_MAIN_BLOCKS = ['jobSummary', 'jobPhotos', 'jobChecklist'] as const;

export function registerJobRegion(eachform: EachformServer<Actor>): void {
  eachform.block('jobSummary', {
    version: '1.0.0',
    description: 'The job details card: schedule, type, value, status and completion.',
    label: 'Summary',
    props: JobRef,
  });
  eachform.block('jobPhotos', {
    version: '1.0.0',
    description: 'The job photos card, with photo verification for supervisors and admins.',
    label: 'Photos',
    props: JobRef,
  });
  eachform.block('jobChecklist', {
    version: '1.0.0',
    description: 'The inspection card: checklist and supervisor approval, with their forms.',
    label: 'Checklist',
    props: JobRef,
  });
  eachform.region(JOB_MAIN_REGION, {
    version: '1.0.0',
    description:
      'Main column of the job details page: the job summary, photos and inspection checklist. A layout may reorder or hide these cards and show the feature’s own records about the job beside them. The context is a hint; the job is re-resolved.',
    label: 'The job page',
    context: JobRef,
    blocks: [...JOB_MAIN_BLOCKS],
    permissions: ['jobs.read'],
    resources: ['jobs.get'],
    // A layout's own records about the job, read only, under the same rule as the job page's
    // feature pages: whoever can see the job sees them. Named like the pages' class, so a
    // feature's collections can show on both.
    accessClasses: {
      'job-anchored': {
        description: 'Records about this job: visible to whoever can see the job.',
        anchor: { entity: 'job', context: 'jobId' },
        operations: ['read', 'list'],
        authorize: async ({ host, tenantId, anchor }) => {
          if (host.tenantExternalId !== tenantId || anchor === null) return false;
          return (await jobEvidenceAccess(host, anchor, 'read')) === 'allowed';
        },
      },
    },
    catalog: {
      authorable: true,
      relationships: [
        { type: 'names', field: '/jobId', entity: 'job', target: 'resource:jobs.get' },
      ],
    },
  });
}
