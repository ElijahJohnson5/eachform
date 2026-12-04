import type { StatusKind } from './status.ts';

export interface CodePanel {
  readonly id: string;
  readonly label: string;
  readonly status: StatusKind;
  /** Shown next to the code: where it comes from and how real it is. */
  readonly note: string;
  readonly lang: 'ts' | 'tsx';
  readonly code: string;
  /** A target interface rather than code that exists: drawn with the illustrative hatch. */
  readonly illustrative?: boolean;
}

/**
 * Code shown on the site. The "Built" samples are abbreviated from the reference host app in
 * the Eachform repository (apps/reference-field-service): real exports, real call shapes. The
 * packages are not published yet, so no sample is an install instruction. Anything that does
 * not exist yet is marked illustrative and says so beside the code.
 */

const REFERENCE_NOTE =
  'Abbreviated from our reference host app. The SDK packages aren’t published yet.';

export const resourceSample: CodePanel = {
  id: 'resource',
  label: 'Expose data',
  status: 'built',
  note: REFERENCE_NOTE,
  lang: 'ts',
  code: `// Server: what features may read, checked by the host's own access rule.
eachform.resource('jobs.get', {
  version: '1.0.0',
  description: 'One job the signed-in user can see, with evidence status.',
  input: JobRef,
  output: JobViewSchema,
  permissions: ['jobs.read'],
  authorize: async ({ host, input }) => {
    const details = await getJobForActor(db, host, input.jobId);
    return details === null ? false : authorized(details);
  },
  resolve: ({ authorized: { job, photos } }) => ({
    id: job.id,
    kind: job.kind,
    verifiedPhotoCount: photos.filter((photo) => photo.verified).length,
  }),
});`,
};

export const actionSample: CodePanel = {
  id: 'action',
  label: 'Approve an action',
  status: 'built',
  note: REFERENCE_NOTE,
  lang: 'ts',
  code: `// Server: a named operation features may call. The host authorizes it and runs its own code.
eachform.action('jobs.recordInspection', {
  version: '1.0.0',
  description: "Records an installation inspection of a job the user works on.",
  input: InspectionInput,
  output: InspectionResult,
  permissions: ['inspections.write'],
  authorize: ({ host, input }) => canRecordEvidence(host, input.jobId),
  run: async ({ host, input: { jobId, ...items } }) => ({
    checklistComplete: (await recordInspection(host, jobId, items)) !== null,
  }),
});`,
};

export const slotSample: CodePanel = {
  id: 'slot',
  label: 'Place features',
  status: 'built',
  note: `${REFERENCE_NOTE} Panels render with the host's own components.`,
  lang: 'tsx',
  code: `// Job page: installed features for this customer render here; nothing when there are none.
<EachformSlot
  name="job.details.sidebar"
  context={{ jobId: job.id }}
  components={fieldOpsComponents}
/>`,
};

export const studioSample: CodePanel = {
  id: 'studio',
  label: 'Embed Studio',
  status: 'developing',
  illustrative: true,
  note: 'Target interface, not an existing API. Studio is in development; this shows the shape we’re aiming for.',
  lang: 'tsx',
  code: `// Target: Studio inside your app, on your session, for customers you allow.
<EachformStudio
  endpoint="/api/eachform/studio"
  components={fieldOpsComponents}
/>`,
};

export const homeSamples: CodePanel[] = [resourceSample, slotSample, studioSample];
export const developerSamples: CodePanel[] = [
  resourceSample,
  actionSample,
  slotSample,
  studioSample,
];
