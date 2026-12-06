// E5-2 (ADR-0037): what the scripted adapter answers in the board suite. A tenant's own Site
// issues feature (issues on each job, with a status, and two action forms that move an issue on:
// Start work and Mark done), then a board of its issues by status on the Site issues page whose
// moves are exactly those two, so the board adds no new way to change a record.

/** What the admin asks for: each message matches one scripted step. */
export const ASK = {
  issues: 'We need to log site issues on each job.',
  board: 'Add a board of issues by status where supervisors can drag an issue on.',
} as const;

export const STATUSES = ['open', 'in_progress', 'done'] as const;
export type IssueStatus = (typeof STATUSES)[number];

const STATUS_LABELS = { open: 'Open', in_progress: 'In progress', done: 'Done' };
const SEVERITY = { low: 'Low', medium: 'Medium', high: 'High' };

/** The board as the plan has it. */
export const BOARD_VIEW = {
  id: 'board',
  kind: 'board',
  title: 'Issue board',
  collection: 'siteIssues',
  groupBy: 'status',
  fields: [
    { label: 'Issue', value: { field: 'title' } },
    { label: 'Severity', value: { field: 'severity' }, options: SEVERITY },
  ],
  options: STATUS_LABELS,
  links: [{ label: 'Open', page: 'site-issue', context: { recordId: { record: 'id' } } }],
  moves: [
    { from: ['open'], to: 'in_progress' },
    { from: ['in_progress'], to: 'done' },
  ],
  columnLimit: 4,
} as const;

export const ISSUES_COLLECTION = {
  description: 'One issue found on a job site.',
  access: 'job-anchored',
  anchor: { field: 'jobId', entity: 'job' },
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'title', 'severity', 'status'],
    properties: {
      jobId: { type: 'string', minLength: 1, maxLength: 128 },
      title: { type: 'string', minLength: 1, maxLength: 120 },
      severity: { type: 'string', enum: ['low', 'medium', 'high'] },
      status: { type: 'string', enum: [...STATUSES] },
    },
  },
  indexes: ['jobId', 'status'],
  maxRecordBytes: 2048,
  maxRecordsPerTenant: 100_000,
};

const AUDIENCE = { roles: ['supervisor', 'admin'] };

/**
 * An action form that moves an issue from `from` to `to` and leaves a note on the job (an action
 * form asks for at least one input, and a transition step takes none).
 */
const moveForm = (id: string, title: string, from: string, to: string, submitLabel: string) => ({
  id,
  kind: 'action',
  title,
  collection: 'siteIssues',
  record: { context: 'recordId' },
  steps: [
    { id, transition: { field: 'status', from: [from], to } },
    {
      id: `${id}Note`,
      action: 'jobs.addInternalNote',
      input: { jobId: { field: 'jobId' }, text: { input: 'note' } },
    },
  ],
  fields: [{ input: 'note', label: 'Note for the job' }],
  submitLabel,
});

export const PAGES = {
  'site-issues': {
    surface: 'custom.page',
    slug: 'site-issues',
    title: 'Site issues',
    navigation: { label: 'Site issues', order: 33 },
    audience: AUDIENCE,
    views: [
      {
        id: 'all',
        kind: 'list',
        title: 'All issues',
        collection: 'siteIssues',
        fields: [
          { label: 'Issue', value: { field: 'title' } },
          { label: 'Status', value: { field: 'status' }, options: STATUS_LABELS },
        ],
        links: [{ label: 'Open', page: 'site-issue', context: { recordId: { record: 'id' } } }],
      },
    ],
  },
  'job-site-issues': {
    surface: 'custom.page',
    slug: 'job-site-issues',
    title: 'Site issues on this job',
    audience: AUDIENCE,
    views: [
      {
        id: 'list',
        kind: 'list',
        collection: 'siteIssues',
        where: { jobId: { context: 'jobId' } },
        fields: [
          { label: 'Issue', value: { field: 'title' } },
          { label: 'Status', value: { field: 'status' }, options: STATUS_LABELS },
        ],
      },
      {
        id: 'add',
        kind: 'create',
        title: 'Log an issue',
        collection: 'siteIssues',
        anchor: { context: 'jobId' },
        set: { status: { const: 'open' } },
        fields: [
          { field: 'title', label: 'Issue' },
          { field: 'severity', label: 'Severity', options: SEVERITY },
        ],
        submitLabel: 'Log the issue',
      },
    ],
  },
  'site-issue': {
    surface: 'custom.page',
    slug: 'site-issue',
    title: 'Site issue',
    audience: AUDIENCE,
    views: [
      {
        id: 'issue',
        kind: 'detail',
        collection: 'siteIssues',
        record: { context: 'recordId' },
        fields: [
          { label: 'Issue', value: { field: 'title' } },
          { label: 'Severity', value: { field: 'severity' }, options: SEVERITY },
          { label: 'Status', value: { field: 'status' }, options: STATUS_LABELS },
        ],
      },
      moveForm('start', 'Start work', 'open', 'in_progress', 'Start work'),
      moveForm('finish', 'Mark done', 'in_progress', 'done', 'Mark done'),
    ],
  },
};

/** The scripted adapter's steps for this suite (before the committed ones). */
export function boardSteps(): readonly unknown[] {
  return [
    {
      when: { includes: ['log site issues on each job'] },
      reply: {
        kind: 'plan',
        message:
          'Drafted Site issues: log an issue on a job, see every issue on one page, and start or finish work on an issue. Supervisors and admins can use the pages.',
        notes: ['New feature: site issues on each job'],
        patch: [
          { op: 'replace', path: '/feature/version', value: '1.0.0' },
          {
            op: 'replace',
            path: '/feature/description',
            value: 'Site issues: issues found on each job, logged from the job and worked through.',
          },
          { op: 'replace', path: '/permissions', value: ['jobs.notes.write', 'jobs.read'] },
          { op: 'add', path: '/collections', value: { siteIssues: ISSUES_COLLECTION } },
          { op: 'replace', path: '/pages', value: PAGES },
        ],
      },
    },
    {
      when: { includes: ['board of issues by status'] },
      reply: {
        kind: 'plan',
        message:
          'Added a board to Site issues, grouped by status. Supervisors and admins can drag an issue from Open to In progress and from In progress to Done, the same moves as Start work and Mark done.',
        patch: [{ op: 'add', path: '/pages/site-issues/views/0', value: BOARD_VIEW }],
      },
    },
  ];
}
