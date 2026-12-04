import { act, cleanup, render, screen } from '@testing-library/react';
import { StrictMode } from 'react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EachformBrowserClient, FetchSlotOptions, SlotRequest } from './client.ts';
import { SlotRequestError } from './client.ts';
import type { HostComponents, PanelFallbackProps, TextProps } from './components.tsx';
import { FeatureSlot, contextKey } from './feature-slot.tsx';
import type { FeatureSlotProps } from './feature-slot.tsx';
import type { SlotResponseEnvelope } from './protocol.ts';
import { EachformProvider } from './provider.tsx';
import type { EachformErrorEvent, EachformProviderProps } from './provider.tsx';
import {
  DIAGNOSTIC_ID,
  nestedConditions,
  nestedStacks,
  panel,
  treeWith,
  whenNode,
} from './test-fixtures.ts';

afterEach(cleanup);

interface PendingCall {
  readonly request: SlotRequest;
  readonly signal: AbortSignal | undefined;
  resolve(response: SlotResponseEnvelope): void;
  reject(error: unknown): void;
}

/** A client whose calls stay pending until the test settles them. */
function controlledClient(): EachformBrowserClient & { readonly calls: PendingCall[] } {
  const calls: PendingCall[] = [];
  return {
    calls,
    fetchSlot(request: SlotRequest, options: FetchSlotOptions = {}): Promise<SlotResponseEnvelope> {
      return new Promise((resolve, reject) => {
        calls.push({ request, signal: options.signal, resolve, reject });
      });
    },
  };
}

function resolvedClient(
  response: SlotResponseEnvelope | (() => SlotResponseEnvelope),
): EachformBrowserClient {
  return {
    fetchSlot: vi.fn<EachformBrowserClient['fetchSlot']>(async () =>
      typeof response === 'function' ? response() : response,
    ),
  };
}

function Page({
  provider,
  slot,
  children,
}: {
  readonly provider: Omit<EachformProviderProps, 'children'>;
  readonly slot?: Partial<FeatureSlotProps>;
  readonly children?: ReactNode;
}): ReactNode {
  return (
    <EachformProvider onError={ignoreErrors} {...provider}>
      <h1>Job details</h1>
      <FeatureSlot name="job.details.sidebar" context={{ jobId: 'job_123' }} {...slot} />
      {children}
    </EachformProvider>
  );
}

const ignoreErrors = (): void => {};

/** Re-renders with a new (but equal) context object each time, keys in a different order. */
function ContextHost({
  client,
  jobId,
  tick,
}: {
  readonly client: EachformBrowserClient;
  readonly jobId: string;
  readonly tick: number;
}): ReactNode {
  return (
    <EachformProvider client={client} onError={ignoreErrors}>
      <p>render {tick}</p>
      <FeatureSlot name="job.details.sidebar" context={{ jobId, scope: { b: 1, a: [true] } }} />
    </EachformProvider>
  );
}

function ThrowingText({ children }: TextProps): ReactNode {
  if (children === 'boom') throw new Error('host component failed');
  return <p>{children}</p>;
}

function HostPanelFallback({ diagnosticId }: PanelFallbackProps): ReactNode {
  return <small data-testid="host-fallback">ref {diagnosticId}</small>;
}

function ThrowingFallback(): ReactNode {
  throw new Error('host fallback failed');
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('FeatureSlot: fetching', () => {
  it('requests the slot with its context and renders the panel', async () => {
    const client = controlledClient();
    render(<Page provider={{ client }} />);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]?.request).toEqual({
      slot: 'job.details.sidebar',
      slotContext: { jobId: 'job_123' },
    });
    await act(async () => client.calls[0]?.resolve({ panels: [panel()] }));
    expect(screen.getByText('Installation compliance')).toBeDefined();
    expect(screen.getByRole('status').textContent).toContain('Over $5,000');
    expect(screen.getByText('in_progress')).toBeDefined();
  });

  it('renders nothing while loading by default, or the loading node', async () => {
    const client = controlledClient();
    const { container, rerender } = render(<Page provider={{ client }} />);
    expect(container.innerHTML).toBe('<h1>Job details</h1>');
    rerender(<Page provider={{ client }} slot={{ loading: <p>Loading…</p> }} />);
    expect(screen.getByText('Loading…')).toBeDefined();
  });

  it('renders nothing when no panel is installed', async () => {
    const { container } = render(<Page provider={{ client: resolvedClient({ panels: [] }) }} />);
    await settle();
    expect(container.innerHTML).toBe('<h1>Job details</h1>');
  });

  it('renders nothing and reports when the request fails, without throwing', async () => {
    const onError = vi.fn<(event: EachformErrorEvent) => void>();
    const client: EachformBrowserClient = {
      fetchSlot: async () => {
        throw new SlotRequestError('http_status', 'slot route answered 500', 500);
      },
    };
    const { container } = render(
      <Page provider={{ client, onError }} slot={{ loading: <p>Loading…</p> }} />,
    );
    await settle();
    expect(container.innerHTML).toBe('<h1>Job details</h1>');
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'request_failed', slot: 'job.details.sidebar' }),
    );
  });

  it('aborts the request on unmount and ignores a late response', async () => {
    const client = controlledClient();
    const { unmount } = render(<Page provider={{ client }} />);
    const call = client.calls[0];
    expect(call?.signal?.aborted).toBe(false);
    unmount();
    expect(call?.signal?.aborted).toBe(true);
    await act(async () => call?.resolve({ panels: [panel()] }));
    expect(screen.queryByText('Installation compliance')).toBeNull();
  });

  it('does not refetch for an equal context object, and aborts the old request on change', async () => {
    const client = controlledClient();
    const { rerender } = render(<ContextHost client={client} jobId="job_1" tick={0} />);
    expect(client.calls).toHaveLength(1);
    rerender(<ContextHost client={client} jobId="job_1" tick={1} />);
    rerender(<ContextHost client={client} jobId="job_1" tick={2} />);
    expect(client.calls).toHaveLength(1);

    rerender(<ContextHost client={client} jobId="job_2" tick={3} />);
    expect(client.calls).toHaveLength(2);
    expect(client.calls[0]?.signal?.aborted).toBe(true);
    expect(client.calls[1]?.request.slotContext).toEqual({
      jobId: 'job_2',
      scope: { a: [true], b: 1 },
    });

    // The stale response loses even if it arrives last.
    await act(async () =>
      client.calls[1]?.resolve({ panels: [panel({ data: { job: { status: 'new' } } })] }),
    );
    await act(async () =>
      client.calls[0]?.resolve({ panels: [panel({ data: { job: { status: 'old' } } })] }),
    );
    expect(screen.getByText('new')).toBeDefined();
    expect(screen.queryByText('old')).toBeNull();
  });

  it('survives StrictMode double effects with one live request', async () => {
    const client = controlledClient();
    render(
      <StrictMode>
        <Page provider={{ client }} />
      </StrictMode>,
    );
    const live = client.calls.filter((call) => call.signal?.aborted === false);
    expect(live).toHaveLength(1);
    await act(async () => live[0]?.resolve({ panels: [panel()] }));
    expect(screen.getAllByText('Installation compliance')).toHaveLength(1);
  });

  it('reports a non-JSON context and renders nothing', async () => {
    const onError = vi.fn<(event: EachformErrorEvent) => void>();
    const client = controlledClient();
    const { container } = render(
      <EachformProvider client={client} onError={onError}>
        <h1>Job details</h1>
        {/* @ts-expect-error -- a Date is not plain JSON */}
        <FeatureSlot name="job.details.sidebar" context={{ when: new Date(0) }} />
      </EachformProvider>,
    );
    await settle();
    expect(client.calls).toHaveLength(0);
    expect(container.innerHTML).toBe('<h1>Job details</h1>');
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'invalid_context' }));
  });

  it('renders nothing outside a provider', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { container } = render(<FeatureSlot name="job.details.sidebar" />);
      expect(container.innerHTML).toBe('');
      expect(error).toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});

describe('FeatureSlot: panel isolation', () => {
  const invalidTrees: readonly [string, unknown][] = [
    ['unknown node type', treeWith({ type: 'iframe', src: 'https://evil.example' })],
    ['bad enum prop', treeWith({ type: 'badge', value: 'x', tone: 'purple' })],
    ['missing required prop', treeWith({ type: 'alert', tone: 'info' })],
    [
      'too many nodes',
      treeWith({
        type: 'stack',
        children: Array.from({ length: 200 }, () => ({ type: 'text', value: 'x' })),
      }),
    ],
    ['too deep', treeWith(nestedStacks(13))],
    ['condition too deep', treeWith(whenNode(nestedConditions(5), { type: 'text', value: 'x' }))],
    ['bad bind path', treeWith({ type: 'text', value: { bind: 'window.document.cookie' } })],
    ['control character', treeWith({ type: 'text', value: `a${String.fromCodePoint(0x202e)}b` })],
  ];

  it.each(invalidTrees)(
    'isolates a tree with %s behind the fallback and keeps other panels',
    async (_label, tree) => {
      const onError = vi.fn<(event: EachformErrorEvent) => void>();
      const client = resolvedClient({
        panels: [
          panel({ tree, diagnosticId: DIAGNOSTIC_ID }),
          panel({ panelId: 'second', diagnosticId: 'f'.repeat(32) }),
        ],
      });
      render(<Page provider={{ client, onError }} />);
      await settle();
      // The host page and the valid panel still render.
      expect(screen.getByRole('heading', { name: 'Job details' })).toBeDefined();
      expect(screen.getByText('Installation compliance')).toBeDefined();
      // The invalid panel shows the fallback with its diagnostic id.
      expect(screen.getByText(DIAGNOSTIC_ID).tagName).toBe('CODE');
      expect(screen.getByText(/could not be displayed/)).toBeDefined();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'invalid_panel',
          diagnosticId: DIAGNOSTIC_ID,
          feature: 'installation-compliance',
          panelId: 'inspection-panel',
        }),
      );
    },
  );

  it('shows the fallback without an id when the diagnostic id itself is malformed', async () => {
    const client = resolvedClient({ panels: [panel({ diagnosticId: '<b>x</b>' })] });
    const { container } = render(<Page provider={{ client }} />);
    await settle();
    expect(screen.getByText(/could not be displayed/)).toBeDefined();
    expect(container.querySelector('code')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('isolates a host component that throws while rendering', async () => {
    const onError = vi.fn<(event: EachformErrorEvent) => void>();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const client = resolvedClient({
        panels: [
          panel({ tree: treeWith({ type: 'text', value: 'boom' }) }),
          panel({ panelId: 'second', tree: treeWith({ type: 'text', value: 'fine' }) }),
        ],
      });
      render(<Page provider={{ client, onError, components: { Text: ThrowingText } }} />);
      await settle();
      expect(screen.getByText('fine')).toBeDefined();
      expect(screen.getByText(DIAGNOSTIC_ID)).toBeDefined();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'render_failed', diagnosticId: DIAGNOSTIC_ID }),
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it('hides failed panels when configured, on the provider or per slot', async () => {
    const client = resolvedClient({ panels: [panel({ tree: treeWith({ type: 'iframe' }) })] });
    const first = render(<Page provider={{ client, panelErrors: 'hide' }} />);
    await settle();
    expect(first.container.innerHTML).toBe('<h1>Job details</h1>');
    first.unmount();

    const second = render(<Page provider={{ client }} slot={{ panelErrors: 'hide' }} />);
    await settle();
    expect(second.container.innerHTML).toBe('<h1>Job details</h1>');
  });

  it('uses the host PanelFallback component', async () => {
    const components: Partial<HostComponents> = { PanelFallback: HostPanelFallback };
    const client = resolvedClient({ panels: [panel({ tree: 'not a tree' })] });
    render(<Page provider={{ client, components }} />);
    await settle();
    expect(screen.getByTestId('host-fallback').textContent).toBe(`ref ${DIAGNOSTIC_ID}`);
  });

  it('renders nothing for the slot when even the host fallback throws', async () => {
    const onError = vi.fn<(event: EachformErrorEvent) => void>();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const components: Partial<HostComponents> = { PanelFallback: ThrowingFallback };
      const client = resolvedClient({ panels: [panel({ tree: 'not a tree' })] });
      const { container } = render(<Page provider={{ client, onError, components }} />);
      await settle();
      expect(container.innerHTML).toBe('<h1>Job details</h1>');
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ kind: 'render_failed' }));
    } finally {
      consoleError.mockRestore();
    }
  });

  it('isolates a panel that is not an object at all', async () => {
    const client = resolvedClient({ panels: ['<script>alert(1)</script>', panel()] });
    const { container } = render(<Page provider={{ client }} />);
    await settle();
    expect(container.querySelector('script')).toBeNull();
    expect(screen.getByText(/could not be displayed/)).toBeDefined();
    expect(screen.getByText('Installation compliance')).toBeDefined();
  });

  it('renders hostile bound data as text', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const client = resolvedClient({
      panels: [panel({ data: { job: { status: hostile, valueCents: 1 } } })],
    });
    const { container } = render(<Page provider={{ client }} />);
    await settle();
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText(hostile).tagName).toBe('DD');
  });
});

describe('contextKey', () => {
  it('is independent of key order and nested the same way', () => {
    expect(contextKey({ b: 1, a: { d: [1, 'x'], c: null } })).toBe(
      contextKey({ a: { c: null, d: [1, 'x'] }, b: 1 }),
    );
    expect(contextKey(undefined)).toBe('{}');
    expect(contextKey({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it('rejects values that are not JSON', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(() => contextKey(cyclic)).toThrow('cycle');
    expect(() => contextKey({ n: Number.NaN })).toThrow('non-finite number');
    expect(() => contextKey({ f: () => 1 })).toThrow('unsupported function');
    expect(() => contextKey({ d: new Date(0) })).toThrow('not a plain object');
    expect(() => contextKey({ a: [undefined] })).toThrow('unsupported undefined');
    expect(() => contextKey(['x'])).toThrow('context must be an object');
  });
});
