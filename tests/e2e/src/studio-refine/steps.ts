// The steps of the M4 slice 3 suite (ADR-0025): following a draft build through the relay, the
// runtime cache, starting a conversation the control plane refuses, and the digests along the
// chain of two Studio publishes and a restore.
import type { Page } from 'playwright';
import { expect } from 'vitest';

import { sessionCookie, USERS } from '../harness.ts';
import { cached, eventually, FEATURE, prop } from '../studio-draft-publish/stack.ts';
import { LONG, RELAY, relay, shown } from '../studio-draft-publish/steps.ts';

/** One published revision's chain, as the suite records it. */
export interface Revision {
  conversation: string;
  draft: number;
  plan: string;
  manifest: string;
  artifact: string;
  binding: string;
  request: string;
  generation: number;
}

export const emptyRevision = (): Revision => ({
  conversation: '',
  draft: 0,
  plan: '',
  manifest: '',
  artifact: '',
  binding: '',
  request: '',
  generation: 0,
});

/** The admin's relay cookie. */
export const admin = () => sessionCookie(USERS.acmeAdmin.email);

/** Starts a conversation through the relay; returns its view. */
export async function startByRelay(): Promise<unknown> {
  const started = await relay(await admin(), 'POST', 'authoring/conversations', {
    feature: FEATURE,
  });
  expect({ status: started.status, body: started.body }).toMatchObject({ status: 201 });
  return started.body;
}

/** One turn through the relay; returns the view. */
export async function turnByRelay(conversation: string, message: string): Promise<unknown> {
  const view = await shown(conversation);
  const answered = await relay(
    await admin(),
    'POST',
    `authoring/conversations/${conversation}/turns`,
    {
      message,
      expectedVersion: prop(view, 'conversation', 'version'),
    },
  );
  expect({ status: answered.status, body: answered.body }).toMatchObject({ status: 201 });
  return answered.body;
}

/** Waits until the conversation's newest build is ready; returns it. */
export function readyBuild(conversation: string): Promise<unknown> {
  return eventually(`a ready build of ${conversation}`, async () => {
    const candidate = prop(await shown(conversation), 'candidates', 0);
    if (prop(candidate, 'state') === 'failed') {
      throw new Error(`build failed: ${JSON.stringify(candidate)}`);
    }
    return prop(candidate, 'state') === 'ready' ? candidate : undefined;
  });
}

/** Whether the runtime's active generation installs `artifact`; that generation, else undefined. */
export function runtimeRuns(artifact: string): Promise<number> {
  return eventually(`the runtime cache runs ${artifact}`, () => {
    const active = prop(cached('state.json'), 'active');
    const sync = cached(`generations/${String(active)}/sync.json`);
    const installed = prop(sync, 'snapshot', 'payload', 'installations');
    return Promise.resolve(
      Array.isArray(installed) && installed.some((item) => prop(item, 'artifact') === artifact)
        ? Number(active)
        : undefined,
    );
  });
}

/** Starts a conversation in the browser that the control plane refuses; returns the reason shown. */
export async function startRefused(page: Page): Promise<string> {
  const panel = page.getByTestId('authoring-panel');
  const over = panel.getByRole('button', { name: 'Start over' });
  if (await over.isVisible()) await over.click();
  await panel.getByLabel('Feature', { exact: true }).selectOption(FEATURE);
  const answered = page.waitForResponse(
    (response) =>
      response.url().endsWith(`${RELAY}/authoring/conversations`) &&
      response.request().method() === 'POST',
  );
  await panel.getByRole('button', { name: 'Start a conversation' }).click();
  const response = await answered;
  expect(response.status()).toBe(409);
  const message = String(prop(await response.json(), 'message'));
  // The panel shows exactly the relay's reason (not an earlier one still on screen).
  const problem = panel.getByTestId('authoring-problem').filter({ hasText: message });
  await problem.waitFor(LONG);
  return (await problem.textContent())?.trim() ?? '';
}

/** The pages of a draft's or an installed revision's preview, by slug. */
export function previewPage(preview: unknown, slug: string): unknown {
  const pages = prop(preview, 'pages');
  return Array.isArray(pages) ? pages.find((page) => prop(page, 'slug') === slug) : undefined;
}

export function logChain(name: string, revision: Revision): void {
  process.stdout.write(
    `M4 slice 3 ${name}: conversation ${revision.conversation} draft ${revision.draft} plan ${revision.plan} -> manifest ${revision.manifest} -> artifact ${revision.artifact} -> binding ${revision.binding} -> request ${revision.request} -> generation ${revision.generation}\n`,
  );
}
