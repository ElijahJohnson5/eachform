import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ChangeList } from './change-list.tsx';
import { RegionLayouts, describeRegion, isRegionFact } from './region-layout.tsx';
import type { RegionFact } from './region-layout.tsx';

afterEach(cleanup);

const LAYOUT: RegionFact = {
  fact: 'region.replace',
  region: 'job.details.main',
  label: 'The job page',
  change: 'added',
  rows: [
    [{ block: 'jobChecklist', label: 'Checklist' }, { content: 'Equipment' }],
    [{ block: 'jobPhotos', label: 'Photos' }],
  ],
  hidden: [{ block: 'jobSummary', label: 'Summary' }],
};

describe('a region layout in the review', () => {
  it('says what the layout does in one sentence', () => {
    expect(describeRegion(LAYOUT)).toBe(
      'Rearranges the job page: Checklist and Equipment side by side, then Photos. Hides Summary.',
    );
    expect(describeRegion({ ...LAYOUT, change: 'removed', rows: [], hidden: [] })).toBe(
      'Gives the job page its usual layout back.',
    );
    expect(isRegionFact(LAYOUT)).toBe(true);
    expect(isRegionFact({ fact: 'page.add' })).toBe(false);
  });

  it('sketches the rows with the host cards and the feature content', () => {
    render(<RegionLayouts facts={[LAYOUT]} />);
    const sketch = screen.getByTestId('region-sketch');
    expect(within(sketch).getByText('Checklist')).toBeDefined();
    expect(within(sketch).getByText('Equipment')).toBeDefined();
    expect(within(sketch).queryByText('Summary')).toBeNull();
    expect(screen.getByText(/Hiding a card only changes the layout/)).toBeDefined();
  });

  it('does not say nothing changes when only the layout does', () => {
    const summary = { changes: [], pageTitles: {}, permissions: {}, firstPublish: false };
    render(<ChangeList summary={summary} rearranges />);
    expect(screen.getByText(/only a page’s layout changes/)).toBeDefined();
    expect(screen.queryByText(/Nothing people see changes/)).toBeNull();
  });
});
