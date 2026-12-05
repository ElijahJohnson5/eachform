// The browser and relay steps of the M4 slice 2 suite (ADR-0024): what the tenant admin does in
// Studio, and what the provider does with the CLI.
import type { Page } from 'playwright';
import { expect } from 'vitest';

import { call, JOBS, sessionCookie, USERS } from '../harness.ts';
import { editorStatus, LONG, publishDraft, startConversation as startIn } from '../studio-ui.ts';
import { approve, FEATURE, latestRequest, prop, stack } from './stack.ts';

export { LONG, send } from '../studio-ui.ts';
export const RELAY = '/api/eachform/studio';
export const JOB = JOBS.acmeCommercialHigh;
const STALE =
  'refused: This request is out of date and cannot be approved. Changed since the request:';

export function browserHeaders(cookie: string): Record<string, string> {
  return {
    cookie,
    origin: stack().appUrl,
    'sec-fetch-site': 'same-origin',
    'x-eachform-request': '1',
  };
}

export function relay(cookie: string, method: 'GET' | 'POST', operation: string, body?: unknown) {
  return call(method, `${RELAY}/${operation}`, {
    base: stack().appUrl,
    headers: browserHeaders(cookie),
    ...(body === undefined ? {} : { body }),
  });
}

export async function shown(conversation: string): Promise<unknown> {
  const cookie = await sessionCookie(USERS.acmeAdmin.email);
  return (await relay(cookie, 'GET', `authoring/conversations/${conversation}`)).body;
}

/** Asks for the build's binding now and requests it through the relay; returns the binding. */
export async function requestAgain(offer: string): Promise<string> {
  const cookie = await sessionCookie(USERS.acmeAdmin.email);
  const preview = await relay(cookie, 'GET', `offers/${offer}/preview`);
  const binding = String(prop(preview.body, 'binding', 'digest'));
  const asked = await relay(cookie, 'POST', `offers/${offer}/publication`, {
    bindingDigest: binding,
  });
  expect(asked.status).toBe(201);
  return binding;
}

/** Starts a new conversation on Equipment Management in the browser; returns its id. */
export async function startConversation(page: Page): Promise<string> {
  const started = await startIn(page, FEATURE);
  expect(started.status).toBe(201);
  return String(prop(started.body, 'conversation', 'id'));
}

/** Waits until the Editor shows the current draft's status (`draft`, `checking`, `ready`, …). */
export const step = (page: Page, kind: string) => editorStatus(page, 'data-status', kind, LONG);

/**
 * Publishes draft `draft` from the Editor: Publish checks exactly that draft (a tested build),
 * the dialog shows the checked version's changes, and Publish requests it.
 */
export async function buildReviewRequest(
  page: Page,
  draft: number,
  version: string,
): Promise<void> {
  await page
    .getByTestId('authoring-preview')
    .getByRole('heading', { name: `Draft ${draft}`, exact: true })
    .waitFor();
  await publishDraft(page, version);
}

export async function approveLatest(): Promise<{ id: string; artifact: string; binding: string }> {
  const request = await latestRequest('tenant-a');
  const found = {
    id: String(request['id']),
    artifact: String(request['artifactDigest']),
    binding: String(request['bindingDigest']),
  };
  const approved = await approve(found.id, found.artifact, found.binding);
  expect({ code: approved.code, stderr: approved.stderr }).toMatchObject({ code: 0 });
  return found;
}

export async function staleApproval(
  member: string,
  build: { artifact: string; request: string },
  binding: string,
) {
  const refused = await approve(build.request, build.artifact, binding);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(
    `${STALE} ${member}. The tenant must review and request it again.`,
  );
  return refused.stderr.trim();
}

export function supervisorPage(cookie: string, slug: string, pageContext: Record<string, string>) {
  return call('POST', '/api/eachform/pages', {
    base: stack().appUrl,
    headers: browserHeaders(cookie),
    body: { surface: 'custom.page', slug, pageContext },
  });
}
