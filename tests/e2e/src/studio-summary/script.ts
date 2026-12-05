// E5-3 (ADR-0036): what the scripted adapter answers in the summary suite. A tenant's own Job
// quotes feature (quotes on each job, with a status and an amount in cents), then a summary of
// its quotes on the Quotes page: open quotes, the total quoted, and quotes by status.

/** What the admin asks for: each message matches one scripted step. */
export const ASK = {
  quotes: 'We need a way to quote each job.',
  summary: 'Add a summary of open jobs by status and total quoted value.',
} as const;

const STATUSES = ['open', 'sent', 'accepted', 'declined'] as const;
export type QuoteStatus = (typeof STATUSES)[number];

/** The summary as the plan has it, before edit mode renames and reorders its tiles. */
export const SUMMARY_VIEW = {
  id: 'glance',
  kind: 'summary',
  title: 'Open work',
  collection: 'quotes',
  tiles: [
    { id: 'open', label: 'Open quotes', op: 'count', where: { status: { const: 'open' } } },
    {
      id: 'quoted',
      label: 'Total quoted',
      op: 'sum',
      field: 'amountCents',
      format: 'money',
      currency: 'USD',
    },
    {
      id: 'won',
      label: 'Accepted value',
      op: 'sum',
      field: 'amountCents',
      where: { status: { const: 'accepted' } },
      format: 'money',
      currency: 'USD',
    },
    { id: 'all', label: 'All quotes', op: 'count' },
  ],
  groups: [
    {
      id: 'bystatus',
      label: 'Quotes by status',
      op: 'count',
      by: 'status',
      options: { open: 'Open', sent: 'Sent', accepted: 'Accepted', declined: 'Declined' },
    },
  ],
} as const;

export const QUOTES_COLLECTION = {
  description: 'One quote given on a job.',
  access: 'job-anchored',
  anchor: { field: 'jobId', entity: 'job' },
  record: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'title', 'status', 'amountCents'],
    properties: {
      jobId: { type: 'string', minLength: 1, maxLength: 128 },
      title: { type: 'string', minLength: 1, maxLength: 120 },
      status: { type: 'string', enum: [...STATUSES] },
      amountCents: { type: 'integer', minimum: 0, maximum: 100_000_000 },
    },
  },
  indexes: ['jobId', 'status'],
  maxRecordBytes: 2048,
  maxRecordsPerTenant: 100_000,
};

const AUDIENCE = { roles: ['supervisor', 'admin'] };

export const PAGES = {
  quotes: {
    surface: 'custom.page',
    slug: 'quotes',
    title: 'Quotes',
    navigation: { label: 'Quotes', order: 30 },
    audience: AUDIENCE,
    views: [
      {
        id: 'jobs',
        kind: 'list',
        source: { resource: 'jobs.list', input: {} },
        items: 'items',
        fields: [
          { label: 'Job', value: { field: 'title' } },
          { label: 'Customer', value: { field: 'customerName' } },
        ],
        links: [{ label: 'Quotes', page: 'job-quotes', context: { jobId: { field: 'id' } } }],
      },
    ],
  },
  'job-quotes': {
    surface: 'custom.page',
    slug: 'job-quotes',
    title: 'Quotes on this job',
    audience: AUDIENCE,
    views: [
      {
        id: 'list',
        kind: 'list',
        title: 'Quotes given',
        collection: 'quotes',
        where: { jobId: { context: 'jobId' } },
        fields: [
          { label: 'Quote', value: { field: 'title' } },
          { label: 'Status', value: { field: 'status' }, display: 'badge' },
          { label: 'Amount (cents)', value: { field: 'amountCents' } },
        ],
      },
      {
        id: 'add',
        kind: 'create',
        title: 'Add a quote',
        collection: 'quotes',
        anchor: { context: 'jobId' },
        fields: [
          { field: 'title', label: 'Quote' },
          { field: 'status', label: 'Status' },
          { field: 'amountCents', label: 'Amount (cents)' },
        ],
        submitLabel: 'Add the quote',
      },
    ],
  },
};

/** The scripted adapter's steps for this suite (before the committed ones). */
export function summarySteps(): readonly unknown[] {
  return [
    {
      when: { includes: ['quote each job'] },
      reply: {
        kind: 'plan',
        message:
          'Drafted Job quotes: a Quotes page listing your jobs, and on each job its quotes (what, status, amount) with a form to add one. Supervisors and admins can open both pages.',
        notes: ['New feature: quotes on each job'],
        patch: [
          { op: 'replace', path: '/feature/version', value: '1.0.0' },
          {
            op: 'replace',
            path: '/feature/description',
            value:
              'Job quotes: the quotes given on each job (what, status, amount), added from the job.',
          },
          { op: 'replace', path: '/permissions', value: ['jobs.read'] },
          { op: 'add', path: '/collections', value: { quotes: QUOTES_COLLECTION } },
          { op: 'replace', path: '/pages', value: PAGES },
        ],
      },
    },
    {
      when: { includes: ['summary of open jobs by status', 'total quoted value'] },
      reply: {
        kind: 'plan',
        message:
          'Added a summary to Quotes: open quotes, the total quoted, the accepted value and all quotes, then quotes by status. It counts only the quotes on jobs the person looking can see.',
        patch: [{ op: 'add', path: '/pages/quotes/views/0', value: SUMMARY_VIEW }],
      },
    },
  ];
}
