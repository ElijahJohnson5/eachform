// Summaries (ADR-0036) through the renderer: numbers and their text, group order and labels, the
// rest of the groups, empty and truncated states, tile links through the host `Link`, a host
// `Summary` mapping, and what assistive technology gets from the default.
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import type { LinkProps, SummaryProps } from './component-props.ts';
import { defaultComponents } from './components.tsx';
import { defaultFormatValue, renderTree } from './render.tsx';
import type { RenderOptions } from './render.tsx';
import { panel } from './test-fixtures.ts';
import { validatePanel } from './validate.ts';

afterEach(cleanup);

const AGGREGATE = {
  open: { op: 'count', where: { status: 'open' } },
  quoted: { op: 'sum', field: 'quoteCents', where: { status: 'open' } },
  overdue: { op: 'sum', field: 'hours' },
  byStatus: { op: 'count', groupBy: 'status', top: 3 },
  valueByRegion: { op: 'sum', field: 'quoteCents', groupBy: 'region' },
};

const SUMMARY = {
  type: 'summary',
  source: 'glance',
  tiles: [
    {
      measure: 'open',
      label: 'Open jobs',
      link: { label: 'View open jobs', page: 'open-jobs', context: { status: 'open' } },
    },
    { measure: 'quoted', label: 'Quoted value', format: 'money', currency: 'USD' },
    { measure: 'overdue', label: 'Hours logged' },
  ],
  groups: [
    {
      measure: 'byStatus',
      label: 'Jobs by status',
      options: { open: 'Open', true: 'Flagged' },
    },
    { measure: 'valueByRegion', label: 'Quoted by region', format: 'money', currency: 'USD' },
  ],
};

const tree = (root: unknown = SUMMARY): unknown => ({
  protocol: 1,
  data: { glance: { query: { collection: 'jobs', aggregate: AGGREGATE } } },
  root,
});

const VALUE = {
  measures: {
    open: { value: 12 },
    quoted: { value: 420_000 },
    overdue: { value: null },
    byStatus: {
      value: 20,
      groups: [
        { key: 'open', value: 12 },
        { key: 'in_progress', value: 4 },
        { key: null, value: 2 },
      ],
      otherGroups: 2,
      otherValue: 2,
    },
    valueByRegion: { value: 0, groups: [], otherGroups: 0, otherValue: 0 },
  },
  truncated: false,
};

/** Validates the panel like the page client does, then renders its tree with `components`. */
function renderSummary(
  value: unknown = VALUE,
  components: RenderOptions['components'] = defaultComponents,
  root: unknown = SUMMARY,
): HTMLElement {
  const result = validatePanel(panel({ tree: tree(root), data: { glance: value } }));
  if (!result.ok) throw new Error(`fixture is invalid: ${result.code} at ${result.path}`);
  const options: RenderOptions = { components, formatValue: defaultFormatValue };
  const scope = { data: { ...result.value.data }, slot: {} };
  return render(<>{renderTree(result.value.tree, scope, options)}</>).container;
}

function html(element: Element | null): HTMLElement {
  if (!(element instanceof HTMLElement)) throw new Error('expected an element');
  return element;
}

const truncatedValue = (): unknown => ({
  ...VALUE,
  measures: { ...VALUE.measures, open: { value: 1000 } },
  truncated: true,
});

describe('summary rendering', () => {
  it('shows each tile as a labelled number, money from minor units, missing sums as a dash', () => {
    const container = renderSummary();
    const terms = [...container.querySelectorAll('dt')].map((term) => term.textContent);
    expect(terms).toEqual(['Open jobs', 'Quoted value', 'Hours logged']);
    const values = [...container.querySelectorAll('.eachform-summary__value')].map(
      (value) => value.textContent,
    );
    expect(values[0]).toBe('12');
    expect(values[1]).toBe('$4,200.00');
    // A sum too large to be exact: a dash for the eye, words for a screen reader.
    expect(values[2]).toBe('—Not available');
  });

  it('ranks groups as given, labels keys by options, words, and "Not set", then the rest', () => {
    renderSummary();
    const list = screen.getByRole('list', { name: 'Jobs by status' });
    const rows = within(list)
      .getAllByRole('listitem')
      .map((row) => row.textContent);
    expect(rows).toEqual(['Open12', 'In progress4', 'Not set2', '2 more2']);
    // Bars are relative to the largest group and hidden from assistive technology.
    const bars = list.querySelectorAll('.eachform-summary__bar');
    expect(bars).toHaveLength(3);
    for (const bar of bars) expect(bar.getAttribute('aria-hidden')).toBe('true');
    const widths = [...list.querySelectorAll<HTMLElement>('.eachform-summary__fill')].map(
      (fill) => fill.style.inlineSize,
    );
    expect(widths).toEqual(['100%', '33.33%', '16.67%']);
  });

  it('shows a group with no records as empty, not as zero bars', () => {
    renderSummary();
    expect(screen.queryByRole('list', { name: 'Quoted by region' })).toBeNull();
    expect(
      screen.getByText('Quoted by region').closest('.eachform-summary__group')?.textContent,
    ).toBe('Quoted by regionNo records yet');
  });

  it('marks every number of a truncated summary as a minimum, and says why', () => {
    const container = renderSummary(truncatedValue());
    const open = html(container.querySelector('.eachform-summary__value'));
    expect(within(open).getByText('1,000+').getAttribute('aria-hidden')).toBe('true');
    expect(within(open).getByText('At least 1,000')).toBeDefined();
    expect(screen.getByText('$4,200.00+')).toBeDefined();
    // A missing number is not "at least" anything.
    expect(container.querySelectorAll('.eachform-summary__value')[2]?.textContent).toBe(
      '—Not available',
    );
    expect(
      screen.getByText('Too many records to count them all, so numbers marked + are minimums.'),
    ).toBeDefined();
  });

  it('says nothing about minimums when every record was counted', () => {
    renderSummary();
    expect(screen.queryByText(/minimums/)).toBeNull();
  });

  it('renders a tile link through the host Link with its literal context', () => {
    const links: LinkProps[] = [];
    function HostLink(props: LinkProps): ReactNode {
      links.push(props);
      return <a href={`/custom/${props.slug}?status=open`}>{props.children}</a>;
    }
    renderSummary(VALUE, { ...defaultComponents, Link: HostLink });
    expect(links).toEqual([
      {
        slug: 'open-jobs',
        path: ['open-jobs'],
        context: { status: 'open' },
        children: 'View open jobs',
      },
    ]);
    const tile = screen.getByText('Open jobs').closest('.eachform-summary__tile');
    expect(within(html(tile)).getByRole('link', { name: 'View open jobs' })).toBeDefined();
  });

  it('passes numbers, text and labels to a host Summary', () => {
    let received: SummaryProps | undefined;
    function HostSummary(props: SummaryProps): ReactNode {
      received = props;
      return <p>host summary</p>;
    }
    renderSummary(truncatedValue(), { ...defaultComponents, Summary: HostSummary });
    expect(screen.getByText('host summary')).toBeDefined();
    expect(received?.source).toBe('glance');
    expect(received?.truncated).toBe(true);
    expect(received?.tiles[1]).toEqual({
      label: 'Quoted value',
      value: 420_000,
      display: '$4,200.00+',
      exact: 'At least $4,200.00',
      format: 'money',
      currency: 'USD',
      lowerBound: true,
    });
    expect(received?.tiles[2]?.lowerBound).toBe(false);
    const status = received?.groups[0];
    expect(status?.rows.map((row) => [row.key, row.label, row.share, row.scale])).toEqual([
      ['open', 'Open', 0.6, 1],
      ['in_progress', 'In progress', 0.2, 4 / 12],
      [null, 'Not set', 0.1, 2 / 12],
    ]);
    expect(status?.others).toEqual({
      groups: 2,
      value: 2,
      display: '2+',
      exact: 'At least 2',
    });
    expect(received?.groups[1]?.rows).toEqual([]);
    expect(received?.groups[1]?.others).toBeNull();
  });

  it('labels boolean and number keys', () => {
    let received: SummaryProps | undefined;
    function HostSummary(props: SummaryProps): ReactNode {
      received = props;
      return null;
    }
    const value = {
      ...VALUE,
      measures: {
        ...VALUE.measures,
        byStatus: {
          value: 6,
          groups: [
            { key: true, value: 3 },
            { key: false, value: 2 },
            { key: 1500, value: 1 },
          ],
          otherGroups: 0,
          otherValue: 0,
        },
      },
    };
    renderSummary(value, { ...defaultComponents, Summary: HostSummary });
    // `options` label a boolean key by its text ("true" reads "Flagged").
    expect(received?.groups[0]?.rows.map((row) => row.label)).toEqual(['Flagged', 'No', '1,500']);
  });

  it('renders only tiles or only groups', () => {
    renderSummary(VALUE, defaultComponents, { ...SUMMARY, groups: undefined });
    expect(screen.queryByRole('list')).toBeNull();
    cleanup();
    const container = renderSummary(VALUE, defaultComponents, { ...SUMMARY, tiles: undefined });
    expect(container.querySelector('dl')).toBeNull();
    expect(screen.getByRole('list', { name: 'Jobs by status' })).toBeDefined();
  });
});

describe('summary accessibility', () => {
  it('pairs every tile label with its value in a description list', () => {
    const container = renderSummary();
    const list = container.querySelector('dl.eachform-summary__tiles');
    expect(list).not.toBeNull();
    for (const tile of container.querySelectorAll('.eachform-summary__tile')) {
      expect(tile.parentElement).toBe(list);
      expect(tile.firstElementChild?.tagName).toBe('DT');
      expect(tile.querySelector('dd.eachform-summary__value')).not.toBeNull();
    }
    expect(screen.getAllByRole('term')).toHaveLength(3);
  });

  it('names each breakdown by its title and gives its total in words', () => {
    renderSummary();
    const list = screen.getByRole('list', { name: 'Jobs by status' });
    const group = html(list.closest('.eachform-summary__group'));
    expect(within(group).getByText('Total:')).toBeDefined();
    expect(within(group).getByText('20')).toBeDefined();
  });

  it('isolates the direction of untrusted labels', () => {
    renderSummary();
    expect(screen.getByText('Open jobs').getAttribute('dir')).toBe('auto');
    expect(screen.getByText('Jobs by status').getAttribute('dir')).toBe('auto');
    expect(screen.getByText('In progress').getAttribute('dir')).toBe('auto');
  });

  it('renders hostile labels as text', () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const container = renderSummary(VALUE, defaultComponents, {
      ...SUMMARY,
      tiles: [{ measure: 'open', label: hostile }],
      groups: [{ measure: 'byStatus', label: 'By status', options: { open: hostile } }],
    });
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getAllByText(hostile)).toHaveLength(2);
  });
});
