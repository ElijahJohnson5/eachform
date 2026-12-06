import type { EachformServer, InferValue } from '@eachform/server';
import { jsonSchema } from '@eachform/server';
import { experimentalBlock, experimentalRegion } from '@eachform/server/regions-experimental';
import type { RegionLayout } from '@eachform/server/regions-experimental';

import type { Actor } from './auth/actor.ts';
import { canAccessJobEvidence } from './jobs/evidence.ts';

// EXPERIMENT (E6-x, ADR-0031 tentative; docs/phase4/e6x-region-experiment.md): the main column
// of the job page as a replaceable region. A replacement may arrange three host blocks and the
// occupying feature's panel; data, permissions and operations stay ours. Each block is one of
// the job page's own cards (app/(app)/jobs/[id]/blocks.tsx), rendered by us with the region's
// context (the job id), which we re-resolve for the signed-in user like the page itself does.
//
// The replacement layouts below are trusted fixtures keyed by the feature that occupies the
// region: one applies only while the runtime serves that feature in job.details.main for the
// organization (its installation), so installing, disabling or rolling it back decides who gets
// it. They stand in for the layout a signed feature artifact will carry once the protocol can
// (E6-p).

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

/** "Checklist first, my equipment list beside it, photos below, no summary." */
const JOB_WORKBENCH: RegionLayout = {
  rows: [
    { cells: [{ block: 'jobChecklist' }, { panel: 'equipment' }] },
    { cells: [{ block: 'jobPhotos' }] },
  ],
};

/** Photos first, then the details. A second trusted replacement (exclusive occupancy). */
const PHOTO_REVIEW: RegionLayout = {
  rows: [{ cells: [{ block: 'jobPhotos' }] }, { cells: [{ block: 'jobSummary' }] }],
};

export function registerJobRegion(eachform: EachformServer<Actor>): void {
  experimentalBlock(eachform, 'jobSummary', {
    version: '1.0.0',
    description: 'The job details card: schedule, type, value, status and completion.',
    props: JobRef,
  });
  experimentalBlock(eachform, 'jobPhotos', {
    version: '1.0.0',
    description: 'The job photos card, with photo verification for supervisors and admins.',
    props: JobRef,
  });
  experimentalBlock(eachform, 'jobChecklist', {
    version: '1.0.0',
    description: 'The inspection card: checklist and supervisor approval, with their forms.',
    props: JobRef,
  });
  experimentalRegion(eachform, JOB_MAIN_REGION, {
    version: '1.0.0',
    description:
      'EXPERIMENTAL. Main column of the job details page: a replacement arranges the job blocks and its own panel. The context is a hint; the job is re-resolved.',
    context: JobRef,
    modes: ['replace'],
    blocks: ['jobSummary', 'jobPhotos', 'jobChecklist'],
    permissions: ['jobs.read'],
    resources: ['jobs.get'],
    // A replacement's own records about a job (record id = job id) follow our evidence rule, as
    // in the sidebar: read when the user can see the job, write while it is open.
    records: {
      authorize: ({ host, id, access }) => canAccessJobEvidence(host, id, access),
      collections: { 'job-workbench': ['kit'] },
    },
    replacements: { 'job-workbench': JOB_WORKBENCH, 'photo-review': PHOTO_REVIEW },
  });
}
