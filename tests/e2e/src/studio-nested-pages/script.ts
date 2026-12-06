// ADR-0039: what the scripted adapter answers in the nested pages suite. The owner's M5 run,
// recorded verbatim in `packages/authoring/src/plan/regressions/m5-equipment-checkouts.plan.json`:
// Equipment (a board of checkouts and a list of jobs with "Check out equipment") with two pages
// opened only from it, the "Check out equipment" form and a checkout's status page.
import { readFileSync } from 'node:fs';

import { REPO } from '../managed/stack.ts';
import { prop } from '../studio-draft-publish/stack.ts';

export const SUITE = { name: 'studio-nested', database: 'eachform_control_e2e_studio_nested' };

/** What the admin asks for: matches the scripted step. */
export const ASK = 'We need to track equipment checked out to people for jobs.';

/** The owner's plan: its pages and collections, as the scripted step sets them. */
function ownersPlan(): unknown {
  return JSON.parse(
    readFileSync(
      `${REPO}packages/authoring/src/plan/regressions/m5-equipment-checkouts.plan.json`,
      'utf8',
    ),
  );
}

/** What the checkout form says on Equipment after it saved (`afterSave`, ADR-0039). */
export const CHECKED_OUT = 'Checked out {equipment}';

/**
 * The owner's pages, the checkout form saying what it checked out. It returns to Equipment
 * without being told (the page is opened only from there).
 */
function pages(plan: unknown): unknown {
  const all = prop(plan, 'pages');
  const views = prop(all, 'equipment-checkout', 'views');
  if (!Array.isArray(views) || typeof views[0] !== 'object' || views[0] === null) {
    throw new Error('the recorded plan has no checkout form');
  }
  Object.assign(views[0], { afterSave: { message: CHECKED_OUT } });
  return all;
}

/** The scripted adapter's step for this suite (before the committed ones). */
export function nestedSteps(): readonly unknown[] {
  const plan = ownersPlan();
  return [
    {
      when: { includes: ['equipment checked out to people'] },
      reply: {
        kind: 'plan',
        message:
          'Drafted Equipment: a board of checkouts, a list of jobs to check equipment out for, a “Check out equipment” form and a page to update a checkout’s status.',
        notes: ['New feature: equipment checkouts'],
        patch: [
          { op: 'replace', path: '/feature/version', value: '1.0.0' },
          {
            op: 'replace',
            path: '/feature/description',
            value: prop(plan, 'feature', 'description'),
          },
          { op: 'replace', path: '/permissions', value: prop(plan, 'permissions') },
          { op: 'add', path: '/collections', value: prop(plan, 'collections') },
          { op: 'replace', path: '/pages', value: pages(plan) },
        ],
      },
    },
  ];
}
