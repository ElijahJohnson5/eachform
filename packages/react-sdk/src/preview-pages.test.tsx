// Page preview against synthetic data (ADR-0020): the production page renderer over a simulated
// client that never calls `fetch`; form writes change only the in-memory copy.

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EachformPage } from './eachform-page.tsx';
import {
  PreviewRecordStore,
  createPreviewPageClient,
  previewAudience,
  previewPagePanel,
} from './preview-pages.ts';
import type { PreviewPageSpec, PreviewRecord, PreviewWrite } from './preview-pages.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const record = (id: string, name: string, jobId: string): PreviewRecord => ({
  id,
  version: 1,
  createdAt: '2026-12-01T09:00:00.000Z',
  updatedAt: '2026-12-01T09:00:00.000Z',
  updatedBy: 'sample-technician',
  body: { name, jobId },
});

const JOB_EQUIPMENT: PreviewPageSpec = {
  id: 'job-equipment',
  slug: 'job-equipment',
  title: 'Job equipment',
  audience: ['supervisor', 'admin'],
  tree: {
    protocol: 1,
    data: {
      items: {
        query: { collection: 'equipment', where: { jobId: { bind: 'slot.jobId' } }, limit: 50 },
      },
    },
    root: {
      type: 'stack',
      children: [
        {
          type: 'list',
          items: { bind: 'data.items.items' },
          item: { type: 'text', value: { bind: 'item.body.name' } },
        },
        {
          type: 'form',
          id: 'add',
          submit: {
            createRecord: { collection: 'equipment', set: { jobId: { bind: 'slot.jobId' } } },
          },
          children: [
            { type: 'input', name: 'name', label: 'Name', inputType: 'text', maxLength: 120 },
          ],
          submitLabel: 'Add equipment',
        },
      ],
    },
  },
};

const EDIT: PreviewPageSpec = {
  id: 'equipment-edit',
  slug: 'equipment-edit',
  title: 'Edit equipment',
  tree: {
    protocol: 1,
    data: { item: { record: { collection: 'equipment', id: { bind: 'slot.recordId' } } } },
    root: { type: 'text', value: { bind: 'data.item.body.name' } },
  },
};

function fixtures(): PreviewRecordStore {
  return new PreviewRecordStore({
    equipment: [record('eq-1', 'Ladder', 'job-1'), record('eq-2', 'Inverter', 'job-2')],
  });
}

describe('page preview', () => {
  it('answers queries and record sources from the fixtures, scoped by the page context', () => {
    const store = fixtures();
    const panel = previewPagePanel(
      'equipment-management',
      JOB_EQUIPMENT,
      store,
      {},
      {
        jobId: 'job-1',
      },
    );
    expect(panel).toMatchObject({
      panelId: 'job-equipment',
      data: { items: { items: [expect.objectContaining({ id: 'eq-1' })], truncated: false } },
    });
    expect(
      previewPagePanel('equipment-management', EDIT, store, {}, { recordId: 'nope' }),
    ).toBeNull();
  });

  it('renders through EachformPage and keeps a created record in the preview copy only', async () => {
    const transport = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', transport);
    const store = fixtures();
    const writes: PreviewWrite[] = [];
    const client = createPreviewPageClient({
      feature: 'equipment-management',
      pages: [JOB_EQUIPMENT, EDIT],
      store,
      resources: {},
      onWrite: (write) => writes.push(write),
    });
    const pageContext = { jobId: 'job-1' };
    render(
      <EachformPage
        page={{
          slug: JOB_EQUIPMENT.slug,
          title: JOB_EQUIPMENT.title,
          panel: previewPagePanel('equipment-management', JOB_EQUIPMENT, store, {}, pageContext),
        }}
        pageContext={pageContext}
        surface="custom.page"
        client={client}
      />,
    );
    expect(screen.getByText('Ladder')).toBeTruthy();
    expect(screen.queryByText('Inverter')).toBeNull();

    await userEvent.type(screen.getByLabelText('Name'), 'Drill');
    await userEvent.click(screen.getByRole('button', { name: 'Add equipment' }));
    await waitFor(() => expect(screen.getByText('Drill')).toBeTruthy());
    expect(writes).toEqual([
      {
        kind: 'create',
        collection: 'equipment',
        id: 'preview-1',
        values: { name: 'Drill', jobId: 'job-1' },
      },
    ]);
    expect(store.list('equipment')).toHaveLength(3);
    expect(fixtures().list('equipment')).toHaveLength(2);
    expect(transport).not.toHaveBeenCalled();
  });

  it('saves a record in the copy and refuses one the preview does not have', async () => {
    const store = fixtures();
    const client = createPreviewPageClient({
      feature: 'equipment-management',
      pages: [EDIT],
      store,
      resources: {},
    });
    const base = {
      surface: 'custom.page',
      slug: 'equipment-edit',
      feature: 'equipment-management',
      pageId: 'equipment-edit',
    };
    const missing = await client.submitPageForm?.({
      ...base,
      pageContext: { recordId: 'eq-1' },
      formId: 'none',
      values: {},
    });
    expect(missing?.kind).toBe('rejected');
    expect(await client.fetchPage?.({ ...base, pageContext: { recordId: 'eq-9' } })).toBeNull();
    expect(store.save('equipment', 'eq-1', { name: 'Step ladder' })?.version).toBe(2);
    expect(store.get('equipment', 'eq-1')?.body).toEqual({ name: 'Step ladder', jobId: 'job-1' });
    // A field submitted as null (an emptied date or amount) is removed, as the host saves it.
    store.save('equipment', 'eq-1', { due: '2027-01-15' });
    store.save('equipment', 'eq-1', { due: null });
    expect(store.get('equipment', 'eq-1')?.body).toEqual({ name: 'Step ladder', jobId: 'job-1' });
  });

  it('explains the page audience and another organization', () => {
    expect(
      previewAudience(JOB_EQUIPMENT, { id: 's', label: 'A supervisor', roles: ['supervisor'] }),
    ).toEqual({
      allowed: true,
    });
    const technician = previewAudience(JOB_EQUIPMENT, {
      id: 't',
      label: 'A technician',
      roles: ['technician'],
    });
    expect(technician).toEqual({
      allowed: false,
      reason: '“Job equipment” is for supervisor and admin users; A technician does not see it.',
    });
    const other = previewAudience(JOB_EQUIPMENT, {
      id: 'o',
      label: 'A supervisor elsewhere',
      roles: ['supervisor'],
      otherOrganization: true,
    });
    expect(other.allowed).toBe(false);
  });
});
