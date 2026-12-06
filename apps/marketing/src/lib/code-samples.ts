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
 * Code shown on the site, abbreviated from the reference host app in the Eachform repository
 * (apps/reference-field-service) and the quickstart (docs/quickstart.md): real exports, real call
 * shapes, checked against main on 2026-12-06. The packages are not published yet, so no sample is
 * an install instruction. Anything that does not exist yet must be marked illustrative and say so
 * beside the code.
 */

const REFERENCE_NOTE =
  'Abbreviated from our reference host app. The SDK packages aren’t published yet.';

export const serverSample: CodePanel = {
  id: 'server',
  label: 'Connect your sign-in',
  status: 'built',
  note: 'From our quickstart. Setup writes this file and leaves you one function to fill in. The SDK packages aren’t published yet.',
  lang: 'ts',
  code: `// Server: your session decides who is who, never the browser.
export const eachform = createEachformServer({
  ...projectConfig(), // app, environment and origin from eachform.json
  resolveUser: async (request) => {
    const session = await getSession(request.headers.get('cookie'));
    return session
      ? { tenantId: session.orgId, id: session.userId, role: session.role }
      : null;
  },
  // Who may publish customer changes live, within your policy.
  studio: { canPublish: (user) => user.role === 'admin' },
});`,
};

export const resourceSample: CodePanel = {
  id: 'resource',
  label: 'Expose data',
  status: 'built',
  note: REFERENCE_NOTE,
  lang: 'ts',
  code: `// Server: what features may read, checked by the host's own access rule.
eachform.resource('jobs.get', {
  version: '1.0.0',
  description: 'One job the signed-in user can see, with photo and checklist status.',
  input: JobRef,
  output: JobViewSchema,
  permissions: ['jobs.read'],
  // What Studio may build with, in words it can use.
  catalog: {
    authorable: true,
    meaning: 'valueCents is the quoted job value in US cents.',
    roles: ['technician', 'supervisor', 'admin'],
  },
  authorize: async ({ host, input }) => {
    const details = await getJobForActor(db, host, input.jobId);
    return details === null ? false : authorized(details);
  },
  resolve: ({ authorized: { job, photos } }) => ({ /* … */ }),
});`,
};

export const actionSample: CodePanel = {
  id: 'action',
  label: 'Approve an action',
  status: 'built',
  note: REFERENCE_NOTE,
  lang: 'ts',
  code: `// Server: a named operation features may call. Your code authorizes and runs it.
eachform.action('jobs.addInternalNote', {
  version: '1.0.0',
  description: 'Adds a staff-only note to a job the signed-in user can see.',
  input: NoteInput,
  output: NoteResult,
  permissions: ['jobs.notes.write'],
  catalog: {
    authorable: true,
    effect: { description: 'Writes one note on the job; notes are never changed or removed.' },
    roles: ['technician', 'supervisor', 'admin'],
  },
  authorize: ({ host, input }) => canAddInternalNote(host, input.jobId),
  run: async ({ host, input, idempotencyKey }) => ({
    noteId: (await addInternalNote(host, input.jobId, input.text, idempotencyKey)).id,
  }),
});`,
};

export const slotSample: CodePanel = {
  id: 'slot',
  label: 'Place features',
  status: 'built',
  note: `${REFERENCE_NOTE} Panels render with the host's own components.`,
  lang: 'tsx',
  code: `// Job page: this customer's panels render here; nothing when there are none.
<EachformSlot
  name="job.details.sidebar"
  context={{ jobId: job.id }}
  components={fieldOpsComponents}
/>`,
};

export const pagesSample: CodePanel = {
  id: 'pages',
  label: 'Add pages',
  status: 'built',
  note: `${REFERENCE_NOTE} One route serves every feature page.`,
  lang: 'tsx',
  code: `// app/(app)/custom/[slug]/page.tsx: a customer's feature pages, in your app shell.
const result = await eachform.resolvePage(trustedContextFor(actor), {
  surface: 'custom.page',
  slug,
  pageContext,
});
if (result.status === 'not_found') notFound();

return (
  <EachformPage
    page={result.page}
    pageContext={pageContext}
    surface="custom.page"
    components={fieldOpsComponents}
  />
);

// Layout: their navigation entries, drawn by your own nav.
const featurePages = await eachform.listNavigation(trustedContextFor(actor));`,
};

export const studioSample: CodePanel = {
  id: 'studio',
  label: 'Embed Studio',
  status: 'built',
  note: `${REFERENCE_NOTE} Studio opens as a drawer on any page, or as a page of its own.`,
  lang: 'tsx',
  code: `// Layout: Studio inside your app, on your session, for the admins you allow.
{actor.role === 'admin' ? (
  <EachformStudioDrawer
    provider="FieldOps"
    instance={studioInstanceFor(trustedContextFor(actor))}
    components={fieldOpsComponents}
  />
) : null}

// Job page: "Customize" opens Studio on this page.
<StudioLauncher surface="job.details.sidebar" page="job page" context={{ jobId: job.id }} />`,
};

export const homeSamples: CodePanel[] = [resourceSample, slotSample, studioSample];
export const developerSamples: CodePanel[] = [
  serverSample,
  resourceSample,
  actionSample,
  pagesSample,
  studioSample,
];
