// Shared helpers for M3 slice 2 (ADR-0018): resolving a customer issue with an internal note, the
// Customer Issue Tracking plan's `resolve` action view on its `issue-status` page. Used by the
// local suite (issues-resolve.e2e.ts) and the managed suite (issues-managed/*.e2e.ts); every
// helper takes the app's base URL, so it works against either stack.
import { randomBytes } from 'node:crypto';

import { getPool } from '../../../apps/reference-field-service/src/server/db/client.ts';
import { call } from './harness.ts';

export const ISSUES = 'customer-issue-tracking';

export type Answer = Awaited<ReturnType<typeof call>>;

export function browserHeaders(base: string, cookie: string): Record<string, string> {
  return { cookie, origin: base, 'sec-fetch-site': 'same-origin', 'x-eachform-request': '1' };
}

/** A browser-shaped request to the app's same-origin page route. */
export function pageRequest(
  base: string,
  cookie: string,
  slug: string,
  pageContext: Record<string, string>,
): Promise<Answer> {
  return call('POST', '/api/eachform/pages', {
    base,
    body: { surface: 'custom.page', slug, pageContext },
    headers: browserHeaders(base, cookie),
  });
}

/** A browser-shaped submit of the Customer Issue Tracking feature (a fresh key unless given). */
export function issueSubmit(
  base: string,
  cookie: string,
  body: {
    slug: string;
    pageContext: Record<string, string>;
    formId: string;
    values: Record<string, unknown>;
    expectedVersion?: number;
    idempotencyKey?: string;
  },
): Promise<Answer> {
  return call('POST', '/api/eachform/page-submit', {
    base,
    body: {
      surface: 'custom.page',
      feature: ISSUES,
      pageId: body.slug,
      idempotencyKey: randomBytes(16).toString('hex'),
      ...body,
    },
    headers: browserHeaders(base, cookie),
  });
}

/** Logs an open issue on `jobId`; returns its id (the job's only issue with that summary). */
export async function logIssue(
  base: string,
  cookie: string,
  jobId: string,
  summary: string,
): Promise<{ id: string; version: number }> {
  const logged = await issueSubmit(base, cookie, {
    slug: 'job-issues',
    pageContext: { jobId },
    formId: 'log',
    values: { summary, details: '', category: 'billing', severity: 'medium' },
  });
  if (logged.status !== 200) throw new Error(`logging an issue answered ${logged.text}`);
  const issue = (await issuesOf(base, cookie, jobId)).find((i) => i.body['summary'] === summary);
  if (!issue) throw new Error(`issue ${summary} not listed`);
  return { id: issue.id, version: issue.version };
}

export interface Issue {
  readonly id: string;
  readonly version: number;
  readonly body: Record<string, unknown>;
}

/** The issues the job's issues page lists. */
export async function issuesOf(base: string, cookie: string, jobId: string): Promise<Issue[]> {
  const page = await pageRequest(base, cookie, 'job-issues', { jobId });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a page-response body
  const body = page.body as { page?: { panel: { data: Record<string, { items: Issue[] }> } } };
  return body.page?.panel.data['items']?.items ?? [];
}

/** The issue `recordId` as its status page reads it (null when the page is not served). */
export async function issueAt(
  base: string,
  cookie: string,
  recordId: string,
): Promise<Issue | null> {
  const page = await pageRequest(base, cookie, 'issue-status', { recordId });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a page-response body
  const body = page.body as { page?: { panel: { data: Record<string, Issue | null> } } };
  return body.page?.panel.data['resolve'] ?? null;
}

/** Resolves an issue with an internal note through the plan's `resolve` action view. */
export function resolveIssue(
  base: string,
  cookie: string,
  recordId: string,
  note: string,
  expectedVersion: number,
  idempotencyKey?: string,
): Promise<Answer> {
  return issueSubmit(base, cookie, {
    slug: 'issue-status',
    pageContext: { recordId },
    formId: 'resolve',
    values: { note },
    expectedVersion,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  });
}

/** Changes an issue's status through the ordinary edit form (the `update` operation). */
export function changeStatus(
  base: string,
  cookie: string,
  recordId: string,
  status: string,
  expectedVersion: number,
): Promise<Answer> {
  return issueSubmit(base, cookie, {
    slug: 'issue-status',
    pageContext: { recordId },
    formId: 'status',
    values: { status },
    expectedVersion,
  });
}

/** The app's internal notes on a job (host table `job_notes`), oldest first. */
export async function notesOf(
  jobId: string,
): Promise<{ body: string; authorId: string; idempotencyKey: string }[]> {
  const result = await getPool().query<{ body: string; authorId: string; idempotencyKey: string }>(
    `SELECT body, author_id AS "authorId", idempotency_key AS "idempotencyKey"
     FROM job_notes WHERE job_id = $1 ORDER BY created_at, id`,
    [jobId],
  );
  return result.rows;
}

/** Marks a job completed directly in the app's database (as completing it would). */
export async function completeJob(jobId: string): Promise<void> {
  await getPool().query(
    "UPDATE jobs SET status = 'completed', completed_at = now() WHERE id = $1",
    [jobId],
  );
}

/** Prints a value verbatim for the slice report (with E2E_VERBOSE=1). */
export function evidence(label: string, value: unknown): void {
  if (process.env['E2E_VERBOSE'] === '1') {
    process.stderr.write(`[evidence] ${label}: ${JSON.stringify(value)}\n`);
  }
}
