// E3-c (ADR-0033) on the M4 slice 2 stack (`studio-draft-publish/stack.ts`) with its own state
// directory and control database: the app's Studio relay starts new features of a tenant's own on
// the scripted adapter, and the provider offers Equipment Management 1.0.0 as a template that no
// tenant has installed.
import { readFileSync, writeFileSync } from 'node:fs';

import type { Browser } from 'playwright';

import { call, sessionCookie } from '../harness.ts';
import { REPO } from '../managed/stack.ts';
import {
  APP_ENV,
  eachform,
  isObject,
  nextGeneration,
  offerBase,
  prop,
  publishBase,
  stack,
  startStack,
  type Base,
  type Suite,
} from '../studio-draft-publish/stack.ts';

export const BLANK: Suite = {
  name: 'studio-blank',
  database: 'eachform_control_e2e_studio_blank',
};

const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
export const RELAY = '/api/eachform/studio';
export const TEMPLATE = 'equipment-management';

/** What the admin asks for: each message matches one scripted new feature. */
export const ASK = {
  loaners: 'We need a way to track loaner tools on each job.',
  yard: 'We need a way to track yard tools lent out on each job.',
  outOfService: 'Add a page that lists out of service equipment for supervisors.',
} as const;

/**
 * The committed Loaner tools step (`new-feature.script.json`) and a second new feature made from
 * it with its own pages and collection (two features never share a page slug).
 */
function newFeatureSteps(): readonly unknown[] {
  const script: unknown = JSON.parse(
    readFileSync(`${FIELDOPS}/authoring/new-feature.script.json`, 'utf8'),
  );
  const steps = prop(script, 'steps');
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('new-feature script: no steps');
  const yard: unknown = JSON.parse(
    JSON.stringify(steps[0])
      .replaceAll('loaner tools', 'yard tools')
      .replaceAll('Loaner tools', 'Yard tools')
      .replaceAll('Tools on loan', 'Yard tools on loan')
      .replaceAll('tool-loans', 'yard-loans')
      .replaceAll('toolLoans', 'yardLoans'),
  );
  return [yard, ...steps];
}

/**
 * Starts the stack and gives the app the new-feature steps before the committed and test steps.
 * The app reads its script when it first serves Studio, which no step of `startStack` does.
 */
export async function startBlankStack(browser: Browser, suite: Suite = BLANK): Promise<Base> {
  await startStack(browser, suite);
  const path = `${REPO}target/e2e-managed-${suite.name}/authoring.script.json`;
  const written: unknown = JSON.parse(readFileSync(path, 'utf8'));
  const steps = prop(written, 'steps');
  writeFileSync(
    path,
    JSON.stringify({
      script: 1,
      steps: [...newFeatureSteps(), ...(Array.isArray(steps) ? steps : [])],
    }),
  );
  // The contract with its catalog (new features' plans pin both), active for every tenant.
  const registered = await eachform(
    'engineer',
    'contracts',
    'push',
    `${FIELDOPS}/contracts/fieldservice.contract.json`,
    ...APP_ENV,
    '--catalog',
    `${FIELDOPS}/contracts/fieldservice.catalog.json`,
  );
  await eachform('publisher', 'contracts', 'activate', String(registered['digest']), ...APP_ENV);
  await nextGeneration(0);
  // The template: built, approved and offered to Studio, installed for no one.
  const template = await publishBase();
  await offerBase(template);
  return template;
}

/** The provider's publish policy preset for the environment. */
export async function setPreset(preset: 'recommended' | 'review-everything'): Promise<void> {
  const set = await eachform('publisher', 'policy', 'preset', preset, ...APP_ENV);
  if (prop(set, 'preset') !== preset) throw new Error(`policy preset: ${JSON.stringify(set)}`);
}

/** A browser-shaped request to the app's Studio relay as `email` (an admin of their tenant). */
export async function relayAs(
  email: string,
  method: 'GET' | 'POST',
  operation: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const answer = await call(method, `${RELAY}/${operation}`, {
    base: stack().appUrl,
    headers: {
      cookie: await sessionCookie(email),
      origin: stack().appUrl,
      'sec-fetch-site': 'same-origin',
      'x-eachform-request': '1',
    },
    ...(body === undefined ? {} : { body }),
  });
  return { status: answer.status, body: answer.body };
}

/** The features Studio lists for `email`'s organization. */
export async function featuresOf(email: string): Promise<readonly Record<string, unknown>[]> {
  const listed = await relayAs(email, 'GET', 'features');
  const features = prop(listed.body, 'features');
  return Array.isArray(features) ? features.filter(isObject) : [];
}

/** Tenant A's installations, per the control plane: feature → artifact. */
export async function installations(tenant: string): Promise<Record<string, unknown>> {
  const listed = await eachform('publisher', 'installations', 'list', ...APP_ENV);
  const items = prop(listed, 'installations');
  return Object.fromEntries(
    (Array.isArray(items) ? items : [])
      .filter((item) => prop(item, 'tenant') === tenant)
      .map((item) => [String(prop(item, 'feature')), prop(item, 'artifact')]),
  );
}
