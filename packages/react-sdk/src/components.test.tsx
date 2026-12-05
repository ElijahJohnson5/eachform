import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DefaultBadge,
  DefaultKeyValue,
  DefaultList,
  DefaultListItem,
  DefaultLoading,
} from './components.tsx';
import { defaultStyles } from './default-styles.ts';
import { humanizeEnum } from './humanize.ts';

afterEach(cleanup);

describe('the default components', () => {
  it('humanizes enum-like badge values and leaves other text alone', () => {
    expect(humanizeEnum('in_progress')).toBe('In progress');
    expect(humanizeEnum('open')).toBe('Open');
    expect(humanizeEnum('out-of-service')).toBe('Out of service');
    for (const text of ['Acme Ltd', 'In progress', 'SLA', 'v1.2', '42', 'Größe', '', 'a__']) {
      expect(humanizeEnum(text)).toBe(text);
    }
    render(<DefaultBadge tone="warning">in_progress</DefaultBadge>);
    const badge = screen.getByText('In progress');
    expect(badge.className).toBe('eachform-badge eachform-badge--warning');
    expect(badge.getAttribute('dir')).toBe('auto');
  });

  it('lays a list out as rows and says so when it is empty', () => {
    const { container, rerender } = render(
      <DefaultList count={2}>
        <DefaultListItem>first</DefaultListItem>
        <DefaultListItem>second</DefaultListItem>
      </DefaultList>,
    );
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(container.querySelector('ul')?.className).toBe('eachform-list');
    rerender(<DefaultList count={0}>{null}</DefaultList>);
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByText('Nothing to show yet.').className).toBe('eachform-list-empty');
  });

  it('pairs each key with its value in a description list', () => {
    render(
      <DefaultKeyValue
        items={[
          { label: 'Status', value: 'Open' },
          { label: 'Owner', value: 'Ada' },
        ]}
      />,
    );
    const terms = screen.getAllByRole('term').map((term) => term.textContent);
    const values = screen.getAllByRole('definition').map((value) => value.textContent);
    expect(terms).toEqual(['Status', 'Owner']);
    expect(values).toEqual(['Open', 'Ada']);
  });

  it('announces a loading placeholder politely, with a label', () => {
    render(<DefaultLoading />);
    expect(screen.getByRole('status', { name: 'Loading…' })).toBeDefined();
    cleanup();
    render(<DefaultLoading label="Loading jobs" />);
    expect(screen.getByRole('status', { name: 'Loading jobs' })).toBeDefined();
  });

  it('ships the same stylesheet as a file and as a string, scoped to eachform classes', () => {
    const file = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '../styles.css'),
      'utf8',
    );
    expect(file).toBe(defaultStyles);
    // Every rule targets an eachform-* class (or is an at-rule, a keyframe step, or a comment).
    const selectors = defaultStyles
      .replaceAll(/\/\*[\s\S]*?\*\//g, '')
      .split('}')
      .map((block) => block.split('{')[0]?.trim() ?? '')
      .filter((selector) => selector !== '' && !selector.startsWith('@'));
    for (const selector of selectors) {
      for (const part of selector.split(',')) {
        expect(part.trim()).toMatch(/eachform-|^(?:from|to|\d+%)$/);
      }
    }
  });
});
