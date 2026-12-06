// @vitest-environment jsdom

// Live read-only previews in Studio (E4): the relay's policy picks the data, "You" reads the
// draft's pages live through the relay's `preview` operation, a sample role is simulated, and
// nothing a form does is sent anywhere: writes stay in the browser, actions are dry runs.

import { draftOverride, useDraftOverride } from '@eachform/react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LIVE_NOTE, readLivePage } from './draft-client.ts';
import { useDraftInPlace } from './draft-in-place.ts';
import type { DraftInPlace } from './draft-in-place.ts';
import { PreviewCanvas } from './preview-canvas.tsx';
import { readBootstrap } from './read.ts';
import { ENDPOINT, BOOTSTRAP, stubRelay } from './test-relay.ts';
import type { RelayCall } from './test-relay.ts';
import type { PreviewFixtureData } from './types.ts';

afterEach(() => {
  cleanup();
  act(() => draftOverride.clear());
  vi.unstubAllGlobals();
});

const CONVERSATION = '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b';
const PREVIEW_PATH = `authoring/conversations/${CONVERSATION}/preview`;
const CLIENT = { endpoint: ENDPOINT, instance: 'instance-acme-ada' };

const TREE = {
  protocol: 1,
  data: {
    job: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } },
  },
  root: {
    type: 'stack',
    children: [
      { type: 'text', value: { bind: 'data.job.title' } },
      {
        type: 'form',
        id: 'note',
        submit: {
          steps: [
            {
              id: 'add',
              action: {
                name: 'jobs.addInternalNote',
                input: { jobId: { bind: 'slot.jobId' }, note: { bind: 'form.note' } },
              },
            },
          ],
        },
        children: [{ type: 'input', name: 'note', label: 'Note', inputType: 'text' }],
        submitLabel: 'Add the note',
      },
    ],
  },
};

const PAGES = [
  { id: 'job-notes', slug: 'job-notes', title: 'Job notes', audience: null, tree: TREE },
];

const FIXTURES: PreviewFixtureData = {
  pageContext: { jobId: 'job_sample' },
  resources: { 'jobs.get': { title: 'Sample job' } },
  records: {},
  samples: [{ id: 'supervisor', label: 'A supervisor', roles: ['supervisor'] }],
};

/** A request as `METHOD path`. */
const sent = (call: RelayCall): string => `${call.method} ${call.path}`;

function livePage(title: string): unknown {
  return {
    page: {
      slug: 'job-notes',
      title: 'Job notes',
      panel: {
        feature: 'job-notes',
        panelId: 'job-notes',
        diagnosticId: 'a'.repeat(32),
        tree: TREE,
        data: { job: { title } },
      },
    },
  };
}

describe('the preview mode Studio is told', () => {
  it('is live only when the relay says so', () => {
    expect(readBootstrap(BOOTSTRAP)?.preview).toBe('synthetic');
    expect(readBootstrap({ ...BOOTSTRAP, preview: { data: 'live-read-only' } })?.preview).toBe(
      'live-read-only',
    );
    expect(readBootstrap({ ...BOOTSTRAP, preview: { data: 'everything' } })?.preview).toBe(
      'synthetic',
    );
  });
});

describe('reading a draft page live', () => {
  it('asks the relay for one page of the draft with the route context, scalars only', async () => {
    const calls = stubRelay({ [`POST ${PREVIEW_PATH}`]: { body: livePage('Roof inverter swap') } });
    const panel = await readLivePage(
      CLIENT,
      CONVERSATION,
      { kind: 'working', turnId: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f' },
      { slug: 'job-notes', pageContext: { jobId: 'job_1', nested: { no: true } } },
    );
    expect(panel?.data).toEqual({ job: { title: 'Roof inverter swap' } });
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      [
        'POST',
        PREVIEW_PATH,
        {
          source: 'working',
          turnId: '6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f',
          slug: 'job-notes',
          pageContext: { jobId: 'job_1' },
        },
      ],
    ]);
    expect(calls[0]?.headers['x-eachform-request']).toBe('1');
  });

  it('is nothing for a page that does not show, and the reason for a refusal', async () => {
    stubRelay({ [`POST ${PREVIEW_PATH}`]: { status: 404, body: { code: 'not_found' } } });
    await expect(
      readLivePage(CLIENT, CONVERSATION, { kind: 'draft' }, { slug: 'x', pageContext: {} }),
    ).resolves.toBeNull();
    stubRelay({
      [`POST ${PREVIEW_PATH}`]: {
        status: 409,
        body: {
          code: 'preview_not_live',
          message: 'This organization previews drafts with sample data.',
        },
      },
    });
    await expect(
      readLivePage(CLIENT, CONVERSATION, { kind: 'draft' }, { slug: 'x', pageContext: {} }),
    ).rejects.toThrow('This organization previews drafts with sample data.');
  });
});

describe('the live preview canvas', () => {
  it('shows your data with the banner, a sample role as simulated, and runs nothing', async () => {
    const calls = stubRelay({ [`POST ${PREVIEW_PATH}`]: { body: livePage('Roof inverter swap') } });
    render(
      <PreviewCanvas
        feature="job-notes"
        pages={PAGES}
        fixtures={FIXTURES}
        draft
        caption="Draft 2"
        live={{
          client: CLIENT,
          conversation: CONVERSATION,
          source: { kind: 'draft' },
          context: { jobId: 'job_1' },
        }}
      />,
    );
    expect(screen.getByTestId('preview-data').textContent).toBe(LIVE_NOTE);
    expect(screen.getByText('Draft 2, real data')).toBeTruthy();
    await screen.findByText('Roof inverter swap');

    // A dry run: the action is described, never sent; the only request was the read.
    await userEvent.type(screen.getByLabelText('Note'), 'Bring the ladder');
    await userEvent.click(screen.getByRole('button', { name: 'Add the note' }));
    await screen.findByText(
      'Would run Add internal note with job ID “job_1” and Note “Bring the ladder”. Only in this preview.',
    );
    expect(calls.map(sent)).toEqual([`POST ${PREVIEW_PATH}`]);

    // A sample role: simulated people on sample data, never the organization's records.
    await userEvent.click(screen.getByRole('radio', { name: 'A supervisor' }));
    expect(screen.getByTestId('preview-data').textContent).toBe('Simulated data for this role');
    await screen.findByText('Sample job');
    expect(screen.getByText('Draft 2, sample data')).toBeTruthy();
    expect(calls.map(sent)).toEqual([`POST ${PREVIEW_PATH}`]);
  });

  it('says why when the relay refuses to read the draft live', async () => {
    stubRelay({
      [`POST ${PREVIEW_PATH}`]: {
        status: 409,
        body: {
          code: 'resource_not_authorable',
          message:
            'This draft reads something Studio can’t preview with your data. Sample data still works.',
        },
      },
    });
    render(
      <PreviewCanvas
        feature="job-notes"
        pages={PAGES}
        fixtures={FIXTURES}
        draft
        caption="Draft 2"
        live={{
          client: CLIENT,
          conversation: CONVERSATION,
          source: { kind: 'draft' },
          context: {},
        }}
      />,
    );
    expect((await screen.findByTestId('preview-refused')).textContent).toContain(
      'can’t preview with your data',
    );
  });
});

function InPlace({ draft }: { readonly draft: DraftInPlace | null }) {
  useDraftInPlace(draft);
  const override = useDraftOverride('job-notes');
  return <p>{override ? `${override.label}: ${override.note}` : 'installed'}</p>;
}

describe('a draft shown in place', () => {
  it('overrides the draft’s pages in this tab while given, and is gone after', () => {
    const draft: DraftInPlace = {
      conversation: CONVERSATION,
      feature: 'job-notes',
      pages: PAGES,
      fixtures: FIXTURES,
      mode: 'live-read-only',
      source: { kind: 'draft' },
      client: CLIENT,
      label: 'Draft 2',
      revision: 'draft-2',
    };
    const view = render(<InPlace draft={draft} />);
    expect(screen.getByText(`Draft 2: ${LIVE_NOTE}`)).toBeTruthy();
    view.rerender(<InPlace draft={null} />);
    expect(screen.getByText('installed')).toBeTruthy();
    view.rerender(<InPlace draft={draft} />);
    view.unmount();
    expect(draftOverride.get()).toBeNull();
  });
});

describe('a live page about a record, opened from nowhere', () => {
  it('says to open Studio from a record or to see it as a sample role', async () => {
    stubRelay({});
    render(
      <PreviewCanvas
        feature="job-notes"
        pages={PAGES}
        fixtures={null}
        draft
        caption="Draft 2"
        live={{
          client: CLIENT,
          conversation: CONVERSATION,
          source: { kind: 'draft' },
          context: {},
        }}
      />,
    );
    // No context to read a job with: the relay answers 404 and the page says what to do.
    await waitFor(() =>
      expect(screen.getByTestId('preview-none').textContent).toContain(
        'This page shows one record at a time. Open Studio from a record',
      ),
    );
  });

  it('switches to sample data in one click when the host has samples', async () => {
    stubRelay({});
    render(
      <PreviewCanvas
        feature="job-notes"
        pages={PAGES}
        fixtures={FIXTURES}
        draft
        caption="Draft 2"
        live={{
          client: CLIENT,
          conversation: CONVERSATION,
          source: { kind: 'draft' },
          context: {},
        }}
      />,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'See it with sample data' }));
    await waitFor(() =>
      expect(screen.getByTestId('preview-page').textContent).toContain('Sample job'),
    );
  });
});

describe('a sample page about a record', () => {
  // Host samples with a list only: the page reads one job, the preview picks one the list has.
  const listed: PreviewFixtureData = {
    pageContext: { jobId: 'not-in-the-samples' },
    resources: {
      'jobs.list': {
        items: [
          { id: 'sample-job-1', title: 'Sample rooftop inverter swap' },
          { id: 'sample-job-2', title: 'Sample panel inspection' },
        ],
      },
    },
    records: {},
    samples: [{ id: 'supervisor', label: 'A supervisor', roles: ['supervisor'] }],
  };

  it('shows a job the sample data has, says which, and switches to another', async () => {
    render(
      <PreviewCanvas feature="job-notes" pages={PAGES} fixtures={listed} draft caption="Draft 2" />,
    );
    const line = await screen.findByText(/^Showing job/);
    expect(line.textContent).toBe(
      'Showing job “Sample rooftop inverter swap” from the sample data.',
    );
    await waitFor(() =>
      expect(screen.getByTestId('preview-page').textContent).toContain(
        'Sample rooftop inverter swap',
      ),
    );
    await userEvent.selectOptions(screen.getByLabelText('Show another job'), 'sample-job-2');
    await waitFor(() =>
      expect(screen.getByTestId('preview-page').textContent).toContain('Sample panel inspection'),
    );
    expect(screen.getByText(/^Showing job/).textContent).toContain('“Sample panel inspection”');
  });
});
