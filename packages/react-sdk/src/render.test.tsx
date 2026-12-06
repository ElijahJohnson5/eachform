import { cleanup, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { defaultComponents } from './components.tsx';
import type {
  AlertProps,
  BadgeProps,
  HostComponents,
  KeyValueProps,
  StackProps,
  TextProps,
} from './components.tsx';
import type { Scope } from './expressions.ts';
import { defaultFormatValue, renderTree } from './render.tsx';
import type { RenderOptions } from './render.tsx';
import { declare, exampleTree, treeWith as bareTree, whenNode } from './test-fixtures.ts';
import { validateTree } from './validate.ts';

afterEach(cleanup);

/** A tree declaring the data keys these tests bind (`job`, `html`). */
const treeWith = (root: unknown): unknown => bareTree(root, declare('job', 'html'));

const scope: Scope = {
  data: { job: { valueCents: 750000, status: 'in_progress', done: true, owner: null } },
  slot: { jobId: 'job_123' },
};

const defaults: RenderOptions = { components: defaultComponents, formatValue: defaultFormatValue };

function renderValid(
  tree: unknown,
  options: RenderOptions = defaults,
  at: Scope = scope,
): HTMLElement {
  const result = validateTree(tree);
  if (!result.ok) throw new Error(`fixture is invalid: ${result.code} at ${result.path}`);
  return render(<>{renderTree(result.value, at, options)}</>).container;
}

describe('default adapters', () => {
  it('renders the reference tree as semantic HTML', () => {
    const container = renderValid(exampleTree());
    const stack = container.firstElementChild;
    expect(stack?.className).toBe('eachform-stack eachform-stack--md');
    expect(screen.getByText('Installation compliance').tagName).toBe('STRONG');
    expect(screen.getByRole('status').textContent).toContain('Over $5,000');
    const list = container.querySelector('dl');
    expect(list?.querySelector('dt')?.textContent).toBe('Status');
    expect(list?.querySelector('dd')?.textContent).toBe('in_progress');
  });

  it('renders text tones, badge tones and stack gaps as class names', () => {
    const container = renderValid(
      treeWith({
        type: 'stack',
        gap: 'sm',
        children: [
          { type: 'text', value: 'muted', tone: 'muted' },
          { type: 'text', value: 'plain' },
          { type: 'badge', value: 'ok', tone: 'success' },
          { type: 'badge', value: 'n' },
        ],
      }),
    );
    expect(container.querySelector('.eachform-stack--sm')).not.toBeNull();
    expect(screen.getByText('muted').className).toBe('eachform-text eachform-text--muted');
    expect(screen.getByText('plain').className).toBe('eachform-text eachform-text--default');
    // Badge values are humanized (`ok` reads "Ok").
    expect(screen.getByText('Ok').className).toBe('eachform-badge eachform-badge--success');
    expect(screen.getByText('N').className).toBe('eachform-badge eachform-badge--neutral');
    expect(screen.getByText('plain').getAttribute('dir')).toBe('auto');
  });

  it('announces danger alerts assertively and other alerts politely, with a title', () => {
    renderValid(
      treeWith({
        type: 'stack',
        children: [
          { type: 'alert', tone: 'danger', title: 'Blocked', body: 'Stop' },
          { type: 'alert', tone: 'info', body: 'FYI' },
        ],
      }),
    );
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Blocked').tagName).toBe('STRONG');
    expect(within(alert).getByText('Stop')).toBeDefined();
    expect(screen.getByRole('status').textContent).toBe('FYI');
  });

  it('renders key-value rows as a description list', () => {
    const container = renderValid(
      treeWith({
        type: 'keyValue',
        items: [
          { label: 'Value', value: { bind: 'data.job.valueCents' } },
          { label: 'Done', value: { bind: 'data.job.done' } },
          { label: 'Owner', value: { bind: 'data.job.owner' } },
          { label: 'Missing', value: { bind: 'data.job.nope' } },
        ],
      }),
    );
    const terms = [...container.querySelectorAll('dt')].map((node) => node.textContent);
    const values = [...container.querySelectorAll('dd')].map((node) => node.textContent);
    expect(terms).toEqual(['Value', 'Done', 'Owner', 'Missing']);
    // Numbers and booleans in RFC 8785 form; null and missing values as an empty value.
    expect(values).toEqual(['750000', 'true', '', '']);
  });
});

/** A binding of `data.job.<field>`. */
const bind = (field: string): unknown => ({ bind: `data.job.${field}` });

describe('default display', () => {
  const values: Scope = {
    data: {
      job: {
        fraction: 0.5,
        big: 1e21,
        small: 5e-7,
        negativeZero: -0,
        yes: true,
        no: false,
        object: { a: 1 },
        list: [1, 2],
        empty: '',
      },
    },
    slot: {},
  };
  const fields = ['fraction', 'big', 'small', 'negativeZero', 'yes', 'no', 'object', 'list'];

  it('shows numbers and booleans in RFC 8785 form and objects and arrays as nothing', () => {
    const container = renderValid(
      treeWith({
        type: 'stack',
        children: fields.map((field) => ({ type: 'text', value: bind(field) })),
      }),
      defaults,
      values,
    );
    const texts = [...container.querySelectorAll('.eachform-text')].map((node) => node.textContent);
    expect(texts).toEqual(['0.5', '1e+21', '5e-7', '0', 'true', 'false', '', '']);
  });

  it('keeps key-value rows with an empty value for null, objects and arrays', () => {
    const container = renderValid(
      treeWith({
        type: 'keyValue',
        items: ['object', 'list', 'missing', 'empty'].map((field) => ({
          label: field,
          value: bind(field),
        })),
      }),
      defaults,
      values,
    );
    expect([...container.querySelectorAll('dt')].map((node) => node.textContent)).toEqual([
      'object',
      'list',
      'missing',
      'empty',
    ]);
    expect([...container.querySelectorAll('dd')].map((node) => node.textContent)).toEqual([
      '',
      '',
      '',
      '',
    ]);
  });

  it('lets a host formatter override it, passing objects and arrays as null', () => {
    const seen: unknown[] = [];
    const container = renderValid(
      treeWith({
        type: 'keyValue',
        items: ['object', 'yes', 'missing'].map((field) => ({ label: field, value: bind(field) })),
      }),
      {
        ...defaults,
        formatValue: (value, slot) => {
          seen.push(value);
          if (value === null) return slot === 'keyValue' ? '—' : '';
          return typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
        },
      },
      values,
    );
    expect(seen).toEqual([null, true, null]);
    expect([...container.querySelectorAll('dd')].map((node) => node.textContent)).toEqual([
      '—',
      'Yes',
      '—',
    ]);
  });
});

function branch(test: unknown, withElse: boolean): unknown {
  return treeWith(
    whenNode(
      test,
      { type: 'text', value: 'then' },
      withElse ? { type: 'text', value: 'else' } : undefined,
    ),
  );
}

describe('bindings and conditions', () => {
  it('renders the then branch, the else branch, or nothing', () => {
    const big = { gt: [{ bind: 'data.job.valueCents' }, 500000] };
    const small = { lt: [{ bind: 'data.job.valueCents' }, 500000] };
    expect(renderValid(branch(big, true)).textContent).toBe('then');
    cleanup();
    expect(renderValid(branch(small, true)).textContent).toBe('else');
    cleanup();
    expect(renderValid(branch(small, false)).innerHTML).toBe('');
  });

  it('resolves slot bindings and renders missing data as empty text', () => {
    const container = renderValid(
      treeWith({
        type: 'stack',
        children: [
          { type: 'text', value: { bind: 'slot.jobId' } },
          { type: 'badge', value: { bind: 'data.job.missing' } },
          { type: 'text', value: false },
        ],
      }),
    );
    expect(screen.getByText('job_123')).toBeDefined();
    expect(container.querySelector('.eachform-badge')?.textContent).toBe('');
    expect(screen.getByText('false')).toBeDefined();
  });

  it('uses a host formatter for every displayed value (not for fixed alert text)', () => {
    const container = renderValid(exampleTree(), {
      ...defaults,
      formatValue: (value, slot) => `${slot}:${String(value)}`,
    });
    expect(container.querySelector('dd')?.textContent).toBe('keyValue:in_progress');
    // Alert text is a fixed string, not a value: it is rendered as it is.
    expect(screen.getByRole('status').textContent).toBe(
      'Over $5,000: photos, checklist and supervisor approval required',
    );
  });
});

describe('host adapters', () => {
  const host: HostComponents = {
    ...defaultComponents,
    Stack: ({ gap, children }: StackProps): ReactNode => (
      <section data-testid="host-stack" data-gap={gap}>
        {children}
      </section>
    ),
    Text: ({ tone, children }: TextProps): ReactNode => <span data-tone={tone}>{children}</span>,
    Badge: ({ tone, children, value }: BadgeProps): ReactNode => (
      <mark data-tone={tone} data-value={value}>
        {children}
      </mark>
    ),
    Alert: ({ tone, title, children }: AlertProps): ReactNode => (
      <aside role="note" data-tone={tone}>
        {title}|{children}
      </aside>
    ),
    KeyValue: ({ items }: KeyValueProps): ReactNode => (
      <table>
        <tbody>
          {items.map((item) => (
            <tr key={item.label}>
              <th>{item.label}</th>
              <td>{item.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    ),
  };

  it('renders every node type through the host components with semantic props', () => {
    const container = renderValid(
      treeWith({
        type: 'stack',
        gap: 'lg',
        children: [
          { type: 'text', value: 'hello', tone: 'strong' },
          { type: 'badge', value: { bind: 'data.job.status' }, tone: 'warning' },
          { type: 'alert', tone: 'success', title: 'T', body: 'B' },
          { type: 'keyValue', items: [{ label: 'Job', value: { bind: 'slot.jobId' } }] },
        ],
      }),
      { ...defaults, components: host },
    );
    expect(screen.getByTestId('host-stack').dataset['gap']).toBe('lg');
    expect(screen.getByText('hello').dataset['tone']).toBe('strong');
    // A host's badge gets the status in words, and the value itself to style it by.
    const badge = screen.getByText('In progress');
    expect(badge.tagName).toBe('MARK');
    expect(badge.dataset['value']).toBe('in_progress');
    expect(screen.getByRole('note').textContent).toBe('T|B');
    expect(container.querySelector('td')?.textContent).toBe('job_123');
    expect(container.querySelector('.eachform-stack')).toBeNull();
  });
});

describe('no injection', () => {
  const hostile = '<script>alert(1)</script><img src=x onerror=alert(2)>';

  it('renders markup in literals and bound data as text', () => {
    const container = renderValid(
      treeWith({
        type: 'stack',
        children: [
          { type: 'text', value: hostile },
          { type: 'badge', value: { bind: 'data.html' } },
          { type: 'alert', tone: 'danger', title: hostile, body: hostile },
          { type: 'keyValue', items: [{ label: hostile, value: { bind: 'data.html' } }] },
        ],
      }),
      defaults,
      { data: { html: hostile }, slot: {} },
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelectorAll('[onerror]')).toHaveLength(0);
    expect(screen.getAllByText(hostile).length).toBeGreaterThanOrEqual(5);
  });

  it('never passes data-derived attributes to the DOM', () => {
    const container = renderValid(exampleTree(), defaults, {
      data: { job: { status: 'javascript:alert(1)', valueCents: 600000 } },
      slot: {},
    });
    for (const element of container.querySelectorAll('*')) {
      for (const attribute of element.attributes) {
        expect(['class', 'dir', 'role']).toContain(attribute.name);
      }
    }
  });
});
