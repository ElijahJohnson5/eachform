import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PanelProps } from './components.tsx';
import { EachformRegion } from './eachform-region.tsx';
import type { RegionRowProps } from './eachform-region.tsx';
import type { EachformErrorEvent } from './events.ts';
import { panel } from './test-fixtures.ts';
import { checkRegion } from './validate-region.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const REGION = 'job.details.main';

function replaced(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'replaced',
    region: REGION,
    feature: 'installation-compliance',
    layout: {
      rows: [
        { cells: [{ block: 'jobChecklist' }, { panel: 'inspection-panel' }] },
        { cells: [{ block: 'jobPhotos' }] },
      ],
    },
    blocks: ['jobChecklist', 'jobPhotos'],
    panels: [panel()],
    ...overrides,
  };
}

const BLOCKS = {
  jobChecklist: <p>Host checklist</p>,
  jobPhotos: <p>Host photos</p>,
};

function Card({ feature, panelId, children }: PanelProps): ReactNode {
  return (
    <section data-testid="card" data-feature={feature} data-panel={panelId}>
      {children}
    </section>
  );
}

function Row({ cells, children }: RegionRowProps): ReactNode {
  return (
    <div data-testid="row" data-cells={cells}>
      {children}
    </div>
  );
}

function Broken(): ReactNode {
  throw new Error('block broke');
}

function show(resolution: unknown, blocks: Record<string, ReactNode> = BLOCKS) {
  const events: EachformErrorEvent[] = [];
  render(
    <EachformRegion
      name={REGION}
      context={{ jobId: 'job_123' }}
      resolution={resolution}
      blocks={blocks}
      components={{ Panel: Card }}
      regionComponents={{ Row }}
      onError={(event) => events.push(event)}
    >
      <p>Host default</p>
    </EachformRegion>,
  );
  return events;
}

describe('EachformRegion', () => {
  it('renders the default for a default resolution, without a request', () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal('fetch', fetch);
    show({ status: 'default', region: REGION, reason: 'no_replacement' });
    expect(screen.getByText('Host default')).toBeDefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('arranges the placed blocks and the feature panel in the layout rows', () => {
    show(replaced());
    expect(screen.queryByText('Host default')).toBeNull();
    const rows = screen.getAllByTestId('row');
    expect(rows.map((row) => row.dataset['cells'])).toEqual(['2', '1']);
    expect(rows[0]?.textContent).toMatch(/^Host checklist.*Installation compliance/);
    expect(rows[1]?.textContent).toBe('Host photos');
    expect(screen.getByTestId('card').dataset['panel']).toBe('inspection-panel');
  });

  it.each([
    ['an unknown member', { extra: 1 }],
    ['another region', { region: 'job.details.sidebar' }],
    ['blocks that do not match the layout', { blocks: ['jobChecklist', 'jobSummary'] }],
    ['a missing panel', { panels: [] }],
    ['an invalid panel', { panels: [panel({ tree: { protocol: 1, root: { type: 'script' } } })] }],
    ["another feature's panel", { panels: [panel({ feature: 'other-feature' })] }],
    [
      'a block placed twice',
      { layout: { rows: [{ cells: [{ block: 'jobPhotos' }, { block: 'jobPhotos' }] }] } },
    ],
    ['props on a block', { layout: { rows: [{ cells: [{ block: 'jobPhotos', props: {} }] }] } }],
  ])('renders the default for %s, and reports it', (_label, overrides) => {
    const events = show(replaced(overrides));
    expect(screen.getByText('Host default')).toBeDefined();
    expect(screen.queryByText('Host photos')).toBeNull();
    expect(events.map((event) => event.kind)).toEqual(['invalid_panel']);
  });

  it('renders the default when a placed block is not supplied', () => {
    show(replaced(), { jobChecklist: <p>Host checklist</p> });
    expect(screen.getByText('Host default')).toBeDefined();
  });

  it('gives way to the default when something in the replacement throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const events = show(replaced(), { ...BLOCKS, jobPhotos: <Broken /> });
    expect(screen.getByText('Host default')).toBeDefined();
    expect(screen.queryByText('Host checklist')).toBeNull();
    expect(events.map((event) => event.kind)).toEqual(['render_failed']);
  });
});

describe('checkRegion', () => {
  const supplied = new Set(['jobChecklist', 'jobPhotos']);

  it('treats anything but a replacement as the default', () => {
    for (const value of [null, 'x', {}, { status: 'default' }, { status: 'REPLACED' }]) {
      expect(checkRegion(value, REGION, supplied)).toEqual({ kind: 'default' });
    }
  });

  it('accepts a well-formed replacement', () => {
    const check = checkRegion(replaced(), REGION, supplied);
    expect(check.kind).toBe('replaced');
    if (check.kind !== 'replaced') throw new Error('unreachable');
    expect([...check.region.panels.keys()]).toEqual(['inspection-panel']);
  });

  it('refuses limits beyond three cells and eight rows', () => {
    const cells = [1, 2, 3, 4].map(() => ({ panel: 'inspection-panel' }));
    expect(checkRegion(replaced({ layout: { rows: [{ cells }] } }), REGION, supplied).kind).toBe(
      'invalid',
    );
    const rows = Array.from({ length: 9 }, () => ({ cells: [{ block: 'jobPhotos' }] }));
    expect(checkRegion(replaced({ layout: { rows } }), REGION, supplied).kind).toBe('invalid');
  });
});
