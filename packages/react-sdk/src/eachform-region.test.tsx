import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ColumnsProps, PanelProps } from './components.tsx';
import { draftOverride } from './draft-override.ts';
import type { RegionDraft } from './draft-override.ts';
import { EachformRegion } from './eachform-region.tsx';
import type { EachformErrorEvent } from './events.ts';
import type { UiTree, ValidPanel } from './protocol.ts';
import { DIAGNOSTIC_ID } from './test-fixtures.ts';
import { checkRegion } from './validate-region.ts';

afterEach(() => {
  cleanup();
  draftOverride.clear();
  vi.unstubAllGlobals();
});

const REGION = 'job.details.main';
const ALL = ['jobSummary', 'jobChecklist', 'jobPhotos'];

const LAYOUT: UiTree = {
  protocol: 1,
  data: { equipment: { resource: 'jobs.get', input: { jobId: { bind: 'slot.jobId' } } } },
  root: {
    type: 'stack',
    children: [
      {
        type: 'columns',
        children: [
          { type: 'hostBlock', block: 'jobChecklist' },
          { type: 'text', value: { bind: 'data.equipment.serial' } },
        ],
      },
      { type: 'hostBlock', block: 'jobPhotos' },
    ],
  },
};

function replaced(tree: unknown = LAYOUT): Record<string, unknown> {
  return {
    status: 'replaced',
    region: REGION,
    feature: 'job-workbench',
    blocks: ['jobChecklist', 'jobPhotos'],
    panel: {
      feature: 'job-workbench',
      panelId: 'job-details-main',
      diagnosticId: DIAGNOSTIC_ID,
      tree,
      data: { equipment: { serial: 'SN-42' } },
    },
  };
}

const DEFAULT = { status: 'default', region: REGION, reason: 'no_replacement', blocks: ALL };

const BLOCKS: Record<string, ReactNode> = {
  jobSummary: <p>Host summary</p>,
  jobChecklist: <p>Host checklist</p>,
  jobPhotos: <p>Host photos</p>,
};

function Row({ cells, children }: ColumnsProps): ReactNode {
  return (
    <div data-testid="row" data-cells={cells}>
      {children}
    </div>
  );
}

function Card({ children }: PanelProps): ReactNode {
  return <section data-testid="card">{children}</section>;
}

function show(resolution: unknown, blocks: Record<string, ReactNode> = BLOCKS) {
  const events: EachformErrorEvent[] = [];
  const view = render(
    <EachformRegion
      name={REGION}
      context={{ jobId: 'job_123' }}
      resolution={resolution}
      blocks={blocks}
      components={{ Columns: Row, Panel: Card }}
      onError={(event) => events.push(event)}
    />,
  );
  return { events, view };
}

const texts = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('p')].map((p) => p.textContent ?? '');

describe('EachformRegion', () => {
  it('renders the default (the blocks in order) without a request', () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    const { view } = show(DEFAULT);
    expect(texts(view.container)).toEqual(['Host summary', 'Host checklist', 'Host photos']);
    expect(view.container.querySelectorAll('[data-region-cell]')).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("renders the tenant's layout: blocks and feature content in rows, the summary hidden", () => {
    const { view } = show(replaced(), {
      jobChecklist: BLOCKS['jobChecklist'],
      jobPhotos: BLOCKS['jobPhotos'],
    });
    expect(texts(view.container)).toEqual(['Host checklist', 'SN-42', 'Host photos']);
    expect(screen.getByTestId('row').dataset['cells']).toBe('2');
    expect(view.container.textContent).not.toContain('Host summary');
    // Feature content sits in the host's panel card; the host's own cards are as supplied.
    expect(screen.getAllByTestId('card').map((card) => card.textContent)).toEqual(['SN-42']);
    expect(
      [...view.container.querySelectorAll('[data-region-cell]')].map((cell) =>
        cell.getAttribute('data-region-cell'),
      ),
    ).toEqual(['block:jobChecklist', 'content', 'block:jobPhotos']);
  });

  it('falls back to the default for a block the host did not supply, and reports it', () => {
    const { view, events } = show(replaced(), { jobChecklist: BLOCKS['jobChecklist'] });
    expect(events[0]).toMatchObject({ kind: 'invalid_panel', slot: REGION });
    expect(texts(view.container)).toEqual(['Host checklist']);
  });

  it('refuses layouts that break the region rules', () => {
    const supplied = new Set(ALL);
    const nested = structuredClone(LAYOUT);
    nested.root = {
      type: 'stack',
      children: [{ type: 'stack', children: [{ type: 'hostBlock', block: 'jobPhotos' }] }],
    };
    expect(checkRegion(replaced(nested), REGION, supplied)).toMatchObject({ kind: 'invalid' });
    const twice = structuredClone(LAYOUT);
    twice.root = {
      type: 'stack',
      children: [
        { type: 'hostBlock', block: 'jobPhotos' },
        { type: 'hostBlock', block: 'jobPhotos' },
      ],
    };
    expect(checkRegion(replaced(twice), REGION, supplied)).toMatchObject({ kind: 'invalid' });
    expect(checkRegion({ ...DEFAULT, region: 'other' }, REGION, supplied)).toMatchObject({
      kind: 'invalid',
    });
    expect(checkRegion(replaced(), REGION, supplied)).toMatchObject({ kind: 'replaced' });
  });

  it('renders a Studio draft of the region in place, under the ribbon', async () => {
    const read = vi.fn<RegionDraft['read']>(async (): Promise<ValidPanel> => ({
      feature: 'job-workbench',
      panelId: 'job-details-main',
      diagnosticId: DIAGNOSTIC_ID,
      tree: LAYOUT,
      data: { equipment: { serial: 'SN-7' } },
    }));
    const { view } = show(DEFAULT);
    act(() => {
      draftOverride.set({
        id: 'conv-1',
        feature: 'job-workbench',
        slugs: [],
        label: 'Not saved yet',
        note: 'Real data · nothing you do here is saved',
        client: { fetchSlot: () => Promise.resolve({ panels: [] }) },
        regions: { [REGION]: { tree: LAYOUT, read } },
      });
    });
    expect(await screen.findByText('SN-7')).toBeTruthy();
    expect(screen.getByText('Previewing draft')).toBeTruthy();
    expect(texts(view.container)).toContain('Host checklist');
    expect(read).toHaveBeenCalledWith({ jobId: 'job_123' }, expect.any(AbortSignal));
    act(() => draftOverride.clear('conv-1'));
    expect(screen.queryByText('Previewing draft')).toBeNull();
  });
});
