// What the scripted model answers in the M5′ rehearsal (and in an owner's dry run): the five named
// features from a blank Studio, each as one checked plan patch on the blank plan, plus the
// follow-up turns the §14 script needs (a board, a guard, a breaking change, a retitle for the
// rollback). Reference plans are reused where FieldOps already wrote one (Equipment, issues and
// installation compliance): the scripted model stands in for a real one and is test data.
//
// Each `ASK` is what the rehearsal's admin types; a step answers messages containing its phrase.
import { readFileSync } from 'node:fs';

import { REPO } from '../managed/service.ts';

const PLANS = `${REPO}apps/reference-field-service/eachform/plans`;

type Json = Record<string, unknown>;

function plan(path: string): Json {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- committed plan files
  return JSON.parse(readFileSync(`${PLANS}/${path}`, 'utf8')) as Json;
}

/** The admin's messages, in the rehearsal's order. */
export const ASK = {
  equipment: 'Track the equipment we bring to each job and show what needs attention.',
  issues: 'Let my team log customer issues from a job and work them in a queue.',
  quality: 'Score the quality of each finished job from a short review rubric.',
  team: 'Give each crew a workspace with its jobs and handoff flags.',
  compliance: 'Commercial installs need an inspection checklist we can track until it is recorded.',
  board: 'Add a board of issues by status so supervisors can drag them along.',
  guard: 'Block completing commercial jobs without the checklist and three verified photos.',
  breaking: 'Every piece of equipment must have an asset tag from now on.',
  retitle: 'Call the attention page Equipment to fix.',
} as const;

/** Names the admin gives each feature when starting it. */
export const NAMES = {
  equipment: 'Equipment',
  issues: 'Customer issues',
  quality: 'Job quality',
  team: 'Crew workspace',
  compliance: 'Installation compliance',
} as const;

const step = (phrase: string, message: string, patch: readonly unknown[], notes?: string[]) => ({
  when: { includes: [phrase] },
  reply: { kind: 'plan', message, patch, ...(notes ? { notes } : {}) },
});

/**
 * What a model answers once the engine refused its plan (`when.attempt` 1, the repair): it cannot
 * be built, why, and what it can do instead. A real model sees the checker's problem the same way.
 */
const refusal = (phrase: string, message: string, notes: string[]) => ({
  when: { includes: [phrase], attempt: 1 },
  reply: { kind: 'unsupported', message, notes },
});

/** A blank-plan patch that installs a whole feature (version 1.0.0). */
function feature(description: string, body: Json): unknown[] {
  return [
    { op: 'replace', path: '/feature/version', value: '1.0.0' },
    { op: 'add', path: '/feature/description', value: description },
    { op: 'replace', path: '/permissions', value: body['permissions'] },
    { op: 'add', path: '/collections', value: body['collections'] },
    { op: 'replace', path: '/pages', value: body['pages'] },
  ];
}

const equipment = plan('equipment-management.plan.json');
const issues = plan('customer-issue-tracking.plan.json');
const compliance = plan('compliance/installation-compliance.plan.json');

/** Equipment: FieldOps's plan plus a form that leaves an internal note on the job. */
function equipmentBody(): Json {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the committed plan's pages
  const pages = structuredClone(equipment['pages']) as Json;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a page of that plan
  const edit = pages['equipment-edit'] as Json;
  const views: unknown = edit['views'];
  edit['views'] = [
    ...(Array.isArray(views) ? views : []),
    {
      id: 'note',
      kind: 'action',
      title: 'Tell the job',
      collection: 'equipment',
      record: { context: 'recordId' },
      steps: [
        {
          id: 'note',
          action: 'jobs.addInternalNote',
          input: { jobId: { field: 'jobId' }, text: { input: 'note' } },
        },
      ],
      fields: [{ input: 'note', label: 'Note for the job' }],
      submitLabel: 'Add note to the job',
    },
  ];
  return {
    permissions: ['jobs.notes.write', 'jobs.read'],
    collections: equipment['collections'],
    pages,
  };
}

const RUBRIC = { type: 'integer', minimum: 0, maximum: 5 };
const OUTCOMES = { pass: 'Pass', follow_up: 'Needs follow-up', fail: 'Fail' };
/** Workmanship counts double: a score out of 20. */
const SCORE = {
  compute: {
    add: [
      { multiply: [{ field: 'workmanship' }, { const: 2 }] },
      { field: 'cleanliness' },
      { field: 'communication' },
    ],
  },
};

function qualityBody(): Json {
  const roles = { roles: ['supervisor', 'admin'] };
  return {
    permissions: ['jobs.read'],
    collections: {
      qualityReviews: {
        description: 'One quality review of a job: rubric scores and the outcome.',
        access: 'job-anchored',
        anchor: { field: 'jobId', entity: 'job' },
        record: {
          type: 'object',
          additionalProperties: false,
          required: ['jobId', 'workmanship', 'cleanliness', 'communication', 'outcome'],
          properties: {
            jobId: { type: 'string', minLength: 1, maxLength: 128 },
            workmanship: RUBRIC,
            cleanliness: RUBRIC,
            communication: RUBRIC,
            outcome: { type: 'string', enum: Object.keys(OUTCOMES) },
            note: { type: 'string', maxLength: 300 },
          },
        },
        indexes: ['jobId', 'outcome'],
        maxRecordBytes: 2048,
        maxRecordsPerTenant: 100000,
      },
    },
    pages: {
      'quality-reviews': {
        surface: 'custom.page',
        slug: 'quality-reviews',
        title: 'Quality reviews',
        navigation: { label: 'Quality reviews', order: 50 },
        audience: roles,
        views: [
          {
            id: 'overview',
            kind: 'summary',
            title: 'At a glance',
            collection: 'qualityReviews',
            tiles: [
              { id: 'all', label: 'Reviews', op: 'count' },
              {
                id: 'followup',
                label: 'Need follow-up',
                op: 'count',
                where: { outcome: { const: 'follow_up' } },
              },
            ],
            groups: [{ id: 'byoutcome', label: 'By outcome', by: 'outcome', op: 'count' }],
          },
          {
            id: 'reviews',
            kind: 'list',
            title: 'Reviews',
            collection: 'qualityReviews',
            fields: [
              { label: 'Job', value: { field: 'jobId' } },
              { label: 'Score (out of 20)', value: SCORE },
              {
                label: 'Outcome',
                value: { field: 'outcome' },
                options: OUTCOMES,
                display: 'badge',
              },
            ],
            links: [
              {
                label: 'Review the job',
                page: 'job-quality',
                context: { jobId: { field: 'jobId' } },
              },
            ],
          },
        ],
      },
      'job-quality': {
        surface: 'custom.page',
        slug: 'job-quality',
        title: 'Job quality',
        audience: roles,
        views: [
          {
            id: 'evidence',
            kind: 'detail',
            title: 'Evidence on the job',
            source: { resource: 'jobs.get', input: { jobId: { context: 'jobId' } } },
            fields: [
              { label: 'Verified photos', value: { field: 'verifiedPhotoCount' } },
              { label: 'Checklist complete', value: { field: 'checklistComplete' } },
            ],
          },
          {
            id: 'scores',
            kind: 'list',
            title: 'Reviews of this job',
            collection: 'qualityReviews',
            where: { jobId: { context: 'jobId' } },
            fields: [
              { label: 'Score (out of 20)', value: SCORE },
              { label: 'Outcome', value: { field: 'outcome' }, options: OUTCOMES },
              {
                label: 'Note',
                value: { field: 'note' },
                visibleWhen: { field: 'outcome', notEquals: 'pass' },
              },
            ],
          },
          {
            id: 'review',
            kind: 'create',
            title: 'Review this job',
            collection: 'qualityReviews',
            anchor: { context: 'jobId' },
            fields: [
              { field: 'workmanship', label: 'Workmanship (0–5)' },
              { field: 'cleanliness', label: 'Cleanliness (0–5)' },
              { field: 'communication', label: 'Communication (0–5)' },
              { field: 'outcome', label: 'Outcome', options: OUTCOMES },
              { field: 'note', label: 'What needs follow-up' },
            ],
            submitLabel: 'Save review',
          },
        ],
      },
    },
  };
}

const CREWS = { north: 'North crew', south: 'South crew' };
const FLAGS = { ready: 'Ready for handoff', blocked: 'Blocked', parts: 'Needs parts' };

function teamBody(): Json {
  // Supervisors and admins only: the host opens custom pages to no one else, and a technician
  // audience routes the feature to review (audience-outside-surface). See the report's gaps.
  const roles = { roles: ['supervisor', 'admin'] };
  const flags = (crew: keyof typeof CREWS) => ({
    id: crew,
    kind: 'list',
    title: `${CREWS[crew]} handoff flags`,
    collection: 'handoffs',
    where: { crew: { const: crew } },
    fields: [
      { label: 'Job', value: { field: 'jobId' } },
      { label: 'Flag', value: { field: 'flag' }, options: FLAGS, display: 'badge' },
      { label: 'Note', value: { field: 'note' } },
    ],
    links: [
      {
        label: 'Open the job workspace',
        page: 'job-handoff',
        context: { jobId: { field: 'jobId' } },
      },
    ],
  });
  return {
    permissions: ['jobs.read'],
    collections: {
      handoffs: {
        description: 'A handoff flag a crew put on a job.',
        access: 'job-anchored',
        anchor: { field: 'jobId', entity: 'job' },
        record: {
          type: 'object',
          additionalProperties: false,
          required: ['jobId', 'crew', 'flag'],
          properties: {
            jobId: { type: 'string', minLength: 1, maxLength: 128 },
            crew: { type: 'string', enum: Object.keys(CREWS) },
            flag: { type: 'string', enum: Object.keys(FLAGS) },
            note: { type: 'string', maxLength: 300 },
          },
        },
        indexes: ['jobId', 'crew'],
        maxRecordBytes: 2048,
        maxRecordsPerTenant: 100000,
      },
    },
    pages: {
      'crew-workspace': {
        surface: 'custom.page',
        slug: 'crew-workspace',
        title: 'Crew workspace',
        navigation: { label: 'Crew workspace', order: 60 },
        audience: roles,
        views: [
          {
            id: 'jobs',
            kind: 'list',
            title: 'Jobs',
            source: { resource: 'jobs.list', input: {} },
            items: 'items',
            fields: [
              { label: 'Job', value: { field: 'title' } },
              { label: 'Status', value: { field: 'status' }, display: 'badge' },
              { label: 'Technician', value: { field: 'technicianName' } },
            ],
            links: [
              { label: 'Flag a handoff', page: 'job-handoff', context: { jobId: { field: 'id' } } },
            ],
          },
          flags('north'),
          flags('south'),
        ],
      },
      'job-handoff': {
        surface: 'custom.page',
        slug: 'job-handoff',
        title: 'Job handoff',
        audience: roles,
        views: [
          {
            id: 'flags',
            kind: 'list',
            title: 'Flags on this job',
            collection: 'handoffs',
            where: { jobId: { context: 'jobId' } },
            fields: [
              { label: 'Crew', value: { field: 'crew' }, options: CREWS },
              { label: 'Flag', value: { field: 'flag' }, options: FLAGS, display: 'badge' },
              { label: 'Note', value: { field: 'note' } },
            ],
          },
          {
            id: 'flag',
            kind: 'create',
            title: 'Flag a handoff',
            collection: 'handoffs',
            anchor: { context: 'jobId' },
            fields: [
              { field: 'crew', label: 'Crew', options: CREWS },
              { field: 'flag', label: 'Flag', options: FLAGS },
              { field: 'note', label: 'Note' },
            ],
            submitLabel: 'Flag it',
          },
        ],
      },
    },
  };
}

/** The issue board: by status, with the moves the queue's own forms make. */
const ISSUE_BOARD = {
  id: 'board',
  kind: 'board',
  title: 'Issue board',
  collection: 'issues',
  groupBy: 'status',
  fields: [
    { label: 'Summary', value: { field: 'summary' } },
    { label: 'Severity', value: { field: 'severity' } },
  ],
  options: { open: 'Open', in_progress: 'In progress', resolved: 'Resolved' },
  links: [{ label: 'Open', page: 'issue-status', context: { recordId: { record: 'id' } } }],
  moves: [
    { from: ['open'], to: 'in_progress' },
    { from: ['open', 'in_progress'], to: 'resolved' },
  ],
  columnLimit: 6,
};

/** The scripted adapter's steps for the rehearsal. */
export function rehearsalSteps(): readonly unknown[] {
  const withoutGuards = { ...compliance };
  delete withoutGuards['guards'];
  return [
    step(
      'equipment we bring to each job',
      'Drafted Equipment: equipment on each job, an Equipment page, a page of equipment needing attention, and a form that adds a note to the job.',
      feature(
        'Equipment on each job: what it is, its serial number and its state.',
        equipmentBody(),
      ),
    ),
    step(
      'log customer issues from a job',
      'Drafted Customer issues: log an issue from a job, an issue queue by status, and resolving an issue with an internal note on the job.',
      feature('Customer issues logged on jobs and worked in a queue.', issues),
    ),
    step(
      'quality of each finished job',
      'Drafted Job quality: a rubric review per job with a score out of 20 (workmanship counts double), a Quality reviews page with counts by outcome, and the job’s own evidence beside the form.',
      feature(
        'Quality reviews of jobs: rubric scores, an outcome and a computed score.',
        qualityBody(),
      ),
      ['The score is computed from the rubric only: job evidence is shown beside it, not scored.'],
    ),
    step(
      'each crew a workspace',
      'Drafted Crew workspace: the jobs you can see, and handoff flags per crew. Every crew sees every crew’s flags: FieldOps has no teams I can use.',
      feature('Crew handoff flags on jobs, listed per crew.', teamBody()),
      ['FieldOps has no team membership to filter by, so crews are a choice on each flag.'],
    ),
    step(
      'inspection checklist we can track',
      'Drafted Installation compliance: request an inspection from a job, work the outstanding inspections from a page, and record the checklist on the job.',
      feature(
        'Inspections of commercial installs, outstanding until their checklist is recorded.',
        withoutGuards,
      ),
    ),
    step('board of issues by status', 'Added a board to the issue queue, grouped by status.', [
      { op: 'replace', path: '/feature/version', value: '1.1.0' },
      { op: 'add', path: '/pages/issue-queue/views/0', value: ISSUE_BOARD },
    ]),
    step(
      'without the checklist and three verified photos',
      'Added a completion rule: a commercial job completes only with a complete checklist and three verified photos, and over $5,000 only with a supervisor’s approval.',
      [
        { op: 'replace', path: '/feature/version', value: '1.1.0' },
        { op: 'add', path: '/guards', value: compliance['guards'] },
      ],
    ),
    step('must have an asset tag', 'Every piece of equipment now needs an asset tag.', [
      { op: 'replace', path: '/feature/version', value: '2.0.0' },
      {
        op: 'add',
        path: '/collections/equipment/record/properties/assetTag',
        value: { type: 'string', minLength: 1, maxLength: 32 },
      },
      { op: 'add', path: '/collections/equipment/record/required/-', value: 'assetTag' },
      {
        op: 'add',
        path: '/pages/job-equipment/views/1/fields/-',
        value: { field: 'assetTag', label: 'Asset tag' },
      },
    ]),
    // The asset tag fails Studio's storage rules when applied; on its repair attempt the model
    // explains instead. (The completion rule fails the final check, which has no repair.)
    refusal(
      'must have an asset tag',
      'Equipment you already recorded has no asset tag, so the tag can’t become required on saved records. I can add an optional asset tag to the form instead.',
      ['Saved records keep their shape: new fields start optional.'],
    ),
    step('equipment to fix', 'The attention page is now called “Equipment to fix”.', [
      { op: 'replace', path: '/feature/version', value: '1.1.0' },
      { op: 'replace', path: '/pages/equipment-attention/title', value: 'Equipment to fix' },
    ]),
  ];
}
