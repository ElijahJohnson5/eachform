import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { ChangeList } from './change-list.tsx';
import { MenuArrangements, describeMenu, isMenuArrangeFact, menuIds } from './menu-arrangement.tsx';
import type { MenuArrangeFact, MenuHideFact } from './menu-arrangement.tsx';

afterEach(cleanup);

const ARRANGED: MenuArrangeFact = {
  fact: 'navigation.arrange',
  menu: 'app.navigation',
  label: 'The main menu',
  change: 'added',
  before: [
    { entry: 'jobs', label: 'Jobs', reserved: true },
    { entry: 'customers', label: 'Customers' },
    { entry: 'team', label: 'Team' },
    { entry: 'customize', label: 'Customize', reserved: true },
  ],
  after: [
    { entry: 'jobs', label: 'Jobs', reserved: true },
    { page: 'equipment', label: 'Equipment' },
    { group: 'Office', items: [{ entry: 'customers', label: 'Clients' }] },
    { entry: 'customize', label: 'Customize', reserved: true },
  ],
  renamed: [{ entry: 'customers', from: 'Customers', to: 'Clients' }],
  hidden: [{ entry: 'team', label: 'Team' }],
};

const HIDES: MenuHideFact = {
  fact: 'navigation.hide',
  menu: 'app.navigation',
  label: 'The main menu',
  entries: [{ entry: 'team', label: 'Team' }],
};

describe('a menu arrangement in the review', () => {
  it('says what the arrangement does in one sentence, without ids', () => {
    const sentence = describeMenu(ARRANGED);
    expect(sentence).toBe(
      'Arranges the main menu: Jobs, Equipment, “Office” (Clients), then Customize. Shows Customers as “Clients”. Hides Team.',
    );
    expect(sentence).not.toMatch(/app\.navigation|customers|team\b/);
    expect(describeMenu({ ...ARRANGED, change: 'removed' })).toBe(
      'Gives the main menu its usual order back.',
    );
    expect(isMenuArrangeFact(ARRANGED)).toBe(true);
    expect(isMenuArrangeFact(HIDES)).toBe(false);
  });

  it('sketches the menu before and after, and says hiding is not access', () => {
    render(<MenuArrangements facts={[ARRANGED, HIDES]} />);
    const sketch = screen.getByTestId('menu-sketch');
    expect(sketch.getAttribute('aria-hidden')).toBe('true');
    expect(within(sketch).getByText('Before')).toBeDefined();
    expect(within(sketch).getByText('After')).toBeDefined();
    expect(within(sketch).getByText('was Customers')).toBeDefined();
    expect(within(sketch).getAllByText('Team')).toHaveLength(1);
    expect(screen.getByTestId('menu-pages-note').textContent).toMatch(
      /^Dashed links are their own pages\. The sketch shows them only where this arrangement/,
    );
    expect(screen.getByTestId('menu-hidden-note').textContent).toMatch(
      /^Team is part of the app\. Hiding a link only changes the menu: the app still decides who may open that page/,
    );
  });

  it('says nothing of pages when the arrangement places none', () => {
    const after = ARRANGED.after.filter((item) => !('page' in item));
    render(<MenuArrangements facts={[{ ...ARRANGED, after }]} />);
    expect(screen.queryByTestId('menu-pages-note')).toBeNull();
  });

  it('keeps ids for the technical details', () => {
    expect(menuIds([ARRANGED, HIDES])).toEqual(['app.navigation (hides entry:team)']);
  });

  it('does not say nothing changes when only the menu does', () => {
    const summary = { changes: [], pageTitles: {}, permissions: {}, firstPublish: false };
    render(<ChangeList summary={summary} arrangesMenu />);
    expect(screen.getByText(/only the app’s menu changes/)).toBeDefined();
  });
});
