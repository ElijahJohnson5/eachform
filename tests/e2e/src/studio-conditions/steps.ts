// E5-4 (ADR-0037) steps: the scripted "Job quotes" feature a tenant admin starts from (a title,
// a status, a quantity and a unit price per quote), and what the admin does in Studio's edit mode
// to add a reason shown and required only for rejected quotes and a total that is quantity × unit
// price. The model writes only the plain first draft; every rule and computed value is a direct
// edit.
import { readFileSync, writeFileSync } from 'node:fs';

import type { Locator, Page } from 'playwright';

import { REPO } from '../managed/stack.ts';
import { prop } from '../studio-draft-publish/stack.ts';
import { editor } from '../studio-ui.ts';

export const ASK = 'We need to keep quotes on each job.';

const STATUS_OPTIONS = { open: 'Open', accepted: 'Accepted', rejected: 'Rejected' };

/** The first draft: quotes on each job, and a page listing the jobs. */
const NEW_FEATURE = {
  when: { includes: ['quotes on each job'] },
  reply: {
    kind: 'plan',
    message:
      'Drafted Job quotes: a page listing your jobs, and on each job its quotes with a form to add one.',
    notes: ['New feature: quotes on each job'],
    patch: [
      { op: 'replace', path: '/feature/version', value: '1.0.0' },
      { op: 'replace', path: '/feature/description', value: 'Quotes on each job.' },
      { op: 'replace', path: '/permissions', value: ['jobs.read'] },
      {
        op: 'add',
        path: '/collections',
        value: {
          jobQuotes: {
            description: 'One quote on a job.',
            access: 'job-anchored',
            anchor: { field: 'jobId', entity: 'job' },
            record: {
              type: 'object',
              additionalProperties: false,
              required: ['jobId', 'title', 'status'],
              properties: {
                jobId: { type: 'string', minLength: 1, maxLength: 128 },
                title: { type: 'string', minLength: 1, maxLength: 120 },
                status: { type: 'string', enum: ['open', 'accepted', 'rejected'] },
                quantity: { type: 'integer', minimum: 0, maximum: 100000 },
                unitPrice: { type: 'integer', kind: 'money', currency: 'USD', minimum: 0 },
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
          'quote-jobs': {
            surface: 'custom.page',
            slug: 'quote-jobs',
            title: 'Job quotes',
            navigation: { label: 'Job quotes', order: 32 },
            audience: { roles: ['supervisor', 'admin'] },
            view: {
              kind: 'list',
              source: { resource: 'jobs.list', input: {} },
              items: 'items',
              fields: [
                { label: 'Job', value: { field: 'title' } },
                { label: 'Customer', value: { field: 'customerName' } },
              ],
              links: [{ label: 'Quotes', page: 'job-quotes', context: { jobId: { field: 'id' } } }],
            },
          },
          'job-quotes': {
            surface: 'custom.page',
            slug: 'job-quotes',
            title: 'Quotes',
            audience: { roles: ['supervisor', 'admin'] },
            views: [
              {
                id: 'quotes',
                kind: 'list',
                title: 'Quotes on this job',
                collection: 'jobQuotes',
                where: { jobId: { context: 'jobId' } },
                fields: [
                  { label: 'Quote', value: { field: 'title' } },
                  { label: 'Status', value: { field: 'status' }, options: STATUS_OPTIONS },
                ],
              },
              {
                id: 'add',
                kind: 'create',
                title: 'Add a quote',
                collection: 'jobQuotes',
                anchor: { context: 'jobId' },
                fields: [
                  { field: 'title', label: 'Quote' },
                  { field: 'status', label: 'Status', options: STATUS_OPTIONS },
                  { field: 'quantity', label: 'Quantity' },
                  { field: 'unitPrice', label: 'Unit price' },
                ],
                submitLabel: 'Add the quote',
              },
            ],
          },
        },
      },
    ],
  },
};

/** Puts this suite's steps before the ones the stack wrote (the app reads them on first use). */
export function addSteps(suite: string): void {
  const path = `${REPO}target/e2e-managed-${suite}/authoring.script.json`;
  const steps = prop(JSON.parse(readFileSync(path, 'utf8')), 'steps');
  writeFileSync(
    path,
    JSON.stringify({ script: 1, steps: [NEW_FEATURE, ...(Array.isArray(steps) ? steps : [])] }),
  );
}

export function panel(page: Page): Locator {
  return editor(page).getByTestId('edit-panel');
}

export function quotesList(page: Page): Locator {
  return panel(page).getByRole('region', { name: 'List: Quotes on this job' });
}

export function quoteForm(page: Page): Locator {
  return panel(page).getByRole('region', { name: 'New-record form: Add a quote' });
}

/** Waits for the edit saved as the admin's `count`th edit turn. */
export async function edited(page: Page, count: number, text: RegExp): Promise<void> {
  await editor(page)
    .locator('[data-testid="authoring-turn"][data-kind="edit"]')
    .nth(count - 1)
    .getByText(text)
    .first()
    .waitFor();
  await editor(page).getByTestId('authoring-working').waitFor({ state: 'detached' });
}

/** "+ Field" Reason (long text) on the new-quote form. */
export async function addReason(page: Page): Promise<void> {
  const form = quoteForm(page);
  await form.getByRole('button', { name: /Add a field/ }).click();
  const fields = form.getByRole('form', { name: 'New field' });
  await fields.getByLabel('Name', { exact: true }).fill('Reason');
  await fields.getByLabel('Type').selectOption({ label: 'Long text' });
  await fields.getByRole('button', { name: 'Add field' }).click();
  await form.getByRole('button', { name: 'Rename field “Reason”' }).waitFor();
}

/**
 * One rule of Reason: "Show “Reason” only when Status is Rejected" or "“Reason” is required when
 * Status is Rejected", written in the sentence builder.
 */
export async function ruleForReason(
  page: Page,
  rule: 'Show only when…' | 'Required when…',
): Promise<Locator> {
  const form = quoteForm(page);
  const toggle = form.getByRole('button', { name: 'Rules for Reason' });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await form.getByRole('button', { name: rule }).click();
  const sentence = form.getByRole('form', {
    name: rule === 'Show only when…' ? 'Show “Reason” only when' : '“Reason” is required when',
  });
  await sentence.getByRole('combobox', { name: 'Field' }).selectOption({ label: 'Status' });
  await sentence.getByRole('combobox', { name: 'How to compare' }).selectOption({ label: 'is' });
  await sentence.getByRole('combobox', { name: 'Value' }).selectOption({ label: 'Rejected' });
  return sentence;
}

/** "+ Computed value" Total = Quantity × Unit price in `view`. */
export async function addTotal(page: Page, view: Locator): Promise<Locator> {
  await view.getByRole('button', { name: /Add a computed value/ }).click();
  const builder = view.getByRole('form', { name: /New computed value/ });
  await builder.getByRole('textbox', { name: 'Name' }).fill('Total');
  await builder.getByRole('combobox', { name: 'First value' }).selectOption({ label: 'Quantity' });
  await builder.getByRole('combobox', { name: 'Operation' }).selectOption({ label: '× times' });
  await builder
    .getByRole('combobox', { name: 'Second value' })
    .selectOption({ label: 'Unit price' });
  await builder.getByText('“Total” is Quantity × Unit price.').waitFor();
  return builder;
}

/** The value a key-value row labelled `label` shows. */
export function valueOf(where: Locator, label: string): Locator {
  return where.locator('dt', { hasText: label }).locator('xpath=following-sibling::dd[1]');
}
