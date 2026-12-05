// E5-1 (ADR-0035) steps: the scripted "Job tasks" feature a tenant admin starts from, and what
// the admin does in Studio's edit mode to give it a due date, a priority, an estimate and an
// assignee. The model writes only the plain first draft (a title per task); every field kind is a
// direct edit in "+ Field".
import { readFileSync, writeFileSync } from 'node:fs';

import type { Locator, Page } from 'playwright';

import { REPO } from '../managed/stack.ts';
import { prop } from '../studio-draft-publish/stack.ts';
import { editor } from '../studio-ui.ts';

export const ASK = 'We need a way to track tasks on each job.';
export const RENAME_LINK = 'Please call the link Task board';

/** The first draft: tasks on each job (a title only), and a page listing the jobs. */
const NEW_FEATURE = {
  when: { includes: ['tasks on each job'] },
  reply: {
    kind: 'plan',
    message:
      'Drafted Job tasks: a page listing your jobs, and on each job its tasks with a form to add one.',
    notes: ['New feature: tasks on each job'],
    patch: [
      { op: 'replace', path: '/feature/version', value: '1.0.0' },
      { op: 'replace', path: '/feature/description', value: 'Tasks on each job.' },
      { op: 'replace', path: '/permissions', value: ['jobs.read'] },
      {
        op: 'add',
        path: '/collections',
        value: {
          jobTasks: {
            description: 'One task on a job.',
            access: 'job-anchored',
            anchor: { field: 'jobId', entity: 'job' },
            record: {
              type: 'object',
              additionalProperties: false,
              required: ['jobId', 'title'],
              properties: {
                jobId: { type: 'string', minLength: 1, maxLength: 128 },
                title: { type: 'string', minLength: 1, maxLength: 120 },
              },
            },
            indexes: ['jobId'],
            maxRecordBytes: 4096,
            maxRecordsPerTenant: 100000,
          },
        },
      },
      {
        op: 'replace',
        path: '/pages',
        value: {
          'task-jobs': {
            surface: 'custom.page',
            slug: 'task-jobs',
            title: 'Job tasks',
            navigation: { label: 'Job tasks', order: 31 },
            audience: { roles: ['supervisor', 'admin'] },
            view: {
              kind: 'list',
              source: { resource: 'jobs.list', input: {} },
              items: 'items',
              fields: [
                { label: 'Job', value: { field: 'title' } },
                { label: 'Customer', value: { field: 'customerName' } },
              ],
              links: [{ label: 'Tasks', page: 'job-tasks', context: { jobId: { field: 'id' } } }],
            },
          },
          'job-tasks': {
            surface: 'custom.page',
            slug: 'job-tasks',
            title: 'Tasks',
            audience: { roles: ['supervisor', 'admin'] },
            views: [
              {
                id: 'tasks',
                kind: 'list',
                title: 'Tasks on this job',
                collection: 'jobTasks',
                where: { jobId: { context: 'jobId' } },
                fields: [{ label: 'Task', value: { field: 'title' } }],
              },
              {
                id: 'add',
                kind: 'create',
                title: 'Add a task',
                collection: 'jobTasks',
                anchor: { context: 'jobId' },
                fields: [{ field: 'title', label: 'Task' }],
                submitLabel: 'Add the task',
              },
            ],
          },
        },
      },
    ],
  },
};

/** A later change on the published feature: a presentation change that opens a draft. */
const RENAME = {
  when: { includes: ['call the link', 'task board'] },
  reply: {
    kind: 'plan',
    message: 'Updated the draft: the navigation link now reads "Task board".',
    patch: [{ op: 'replace', path: '/pages/task-jobs/navigation/label', value: 'Task board' }],
  },
};

/** Puts this suite's steps before the ones the stack wrote (the app reads them on first use). */
export function addSteps(suite: string): void {
  const path = `${REPO}target/e2e-managed-${suite}/authoring.script.json`;
  const steps = prop(JSON.parse(readFileSync(path, 'utf8')), 'steps');
  writeFileSync(
    path,
    JSON.stringify({
      script: 1,
      steps: [NEW_FEATURE, RENAME, ...(Array.isArray(steps) ? steps : [])],
    }),
  );
}

export function panel(page: Page): Locator {
  return editor(page).getByTestId('edit-panel');
}

export function tasksList(page: Page): Locator {
  return panel(page).getByRole('region', { name: 'List: Tasks on this job' });
}

export function taskForm(page: Page): Locator {
  return panel(page).getByRole('region', { name: 'New-record form: Add a task' });
}

/** Waits for the edit saved as the admin's `count`th edit turn. */
export async function edited(page: Page, count: number, text: RegExp): Promise<void> {
  await editor(page)
    .locator('[data-testid="authoring-turn"][data-kind="edit"]')
    .nth(count - 1)
    .getByText(text)
    .first()
    .waitFor();
}

/** "+ Field" on the new-task form, in the words the form offers. */
export async function addField(
  page: Page,
  input: {
    readonly name: string;
    readonly type: string;
    readonly currency?: string;
    readonly choices?: string;
  },
): Promise<void> {
  const form = taskForm(page);
  await form.getByRole('button', { name: /Add a field/ }).click();
  const fields = form.getByRole('form', { name: 'New field' });
  await fields.getByLabel('Name', { exact: true }).fill(input.name);
  await fields.getByLabel('Type').selectOption({ label: input.type });
  if (input.currency) await fields.getByLabel('Currency').selectOption(input.currency);
  if (input.choices) await fields.getByLabel('Choices').fill(input.choices);
  await fields.getByRole('button', { name: 'Add field' }).click();
}

/** Waits until the new-task form shows the field just added (the saved draft is back). */
export async function added(page: Page, label: string): Promise<void> {
  await taskForm(page)
    .getByRole('button', { name: `Rename field “${label}”` })
    .waitFor();
  await editor(page).getByTestId('authoring-working').waitFor({ state: 'detached' });
}

/** Shows a hidden field in the tasks list. */
export async function showInList(page: Page, label: string): Promise<void> {
  await tasksList(page)
    .getByRole('button', { name: `Show ${label}` })
    .click();
  await tasksList(page)
    .getByRole('button', { name: `Hide ${label}` })
    .waitFor();
}

/** Fills the new-task form of a page or preview sheet and submits it. */
export async function addTask(
  where: Locator,
  task: {
    readonly title: string;
    readonly due: string;
    readonly priority: string;
    readonly estimate: string;
    readonly assignee: string;
  },
): Promise<void> {
  await where.getByLabel('Task', { exact: true }).fill(task.title);
  await where.getByLabel('Due date').fill(task.due);
  await where.getByLabel('Priority').selectOption({ label: task.priority });
  await where.getByLabel('Estimate').fill(task.estimate);
  await where.getByLabel('Assignee').selectOption({ label: task.assignee });
  await where.getByRole('button', { name: 'Add the task' }).click();
}
