'use client';

import { createContext, use, useMemo } from 'react';
import type { ReactNode } from 'react';

import { createBrowserClient } from './client.ts';
import type { AdaptiveBrowserClient } from './client.ts';
import { defaultComponents } from './components.tsx';
import type { HostComponents } from './components.tsx';
import { defaultFormatValue } from './render.tsx';
import type { ValueFormatter } from './render.tsx';

/** What to show in place of a panel that is invalid or failed to render. */
export type PanelErrorDisplay = 'fallback' | 'hide';

export type AdaptiveErrorKind =
  /** The slot request failed (network, HTTP status, bad JSON, invalid envelope). */
  | 'request_failed'
  /** The slot context passed to `FeatureSlot` is not plain JSON. */
  | 'invalid_context'
  /** A panel or its tree failed client-side validation. */
  | 'invalid_panel'
  /** A panel threw while rendering (e.g. inside a host component). */
  | 'render_failed';

/**
 * A diagnostic event for host logging. Contains identifiers, codes and validation paths only,
 * never panel data or slot context values.
 */
export interface AdaptiveErrorEvent {
  readonly kind: AdaptiveErrorKind;
  readonly slot: string;
  readonly message: string;
  readonly diagnosticId?: string;
  readonly feature?: string;
  readonly panelId?: string;
  /** The underlying error, for `request_failed` and `render_failed`. */
  readonly error?: unknown;
}

export interface AdaptiveProviderProps {
  /**
   * Browser client from `createBrowserClient()`. Optional: without it the provider creates one
   * for {@link endpoint}, so a server component can render the provider with serializable props
   * only. If you pass one, create it once (module scope), not during render: a new client
   * identity makes every `FeatureSlot` fetch again.
   */
  readonly client?: AdaptiveBrowserClient;
  /**
   * Same-origin path of the host's slot route, used when no `client` is given. Default
   * `/api/adaptive/slots`.
   */
  readonly endpoint?: string;
  /** Host adapters; any component left out uses the default semantic-HTML adapter. */
  readonly components?: Partial<HostComponents>;
  /** Display formatting for bound and literal values (default: {@link defaultFormatValue}). */
  readonly formatValue?: ValueFormatter;
  /** Default for `FeatureSlot`'s `panelErrors` (default `'fallback'`). */
  readonly panelErrors?: PanelErrorDisplay;
  /** Called for every slot or panel failure. Defaults to a `console.warn` without data values. */
  readonly onError?: (event: AdaptiveErrorEvent) => void;
  readonly children?: ReactNode;
}

export interface AdaptiveConfig {
  readonly client: AdaptiveBrowserClient;
  readonly components: HostComponents;
  readonly formatValue: ValueFormatter;
  readonly panelErrors: PanelErrorDisplay;
  readonly onError: (event: AdaptiveErrorEvent) => void;
}

function warn(event: AdaptiveErrorEvent): void {
  const ids = [event.feature, event.panelId, event.diagnosticId].filter(Boolean).join(' ');
  console.warn(
    `[adaptive] ${event.kind} in slot ${event.slot}${ids ? ` (${ids})` : ''}: ${event.message}`,
  );
}

/** Defaults overridden by every host adapter that is actually provided (`undefined` is ignored). */
function mergeComponents(overrides: Partial<HostComponents> | undefined): HostComponents {
  if (!overrides) return defaultComponents;
  return {
    Stack: overrides.Stack ?? defaultComponents.Stack,
    Text: overrides.Text ?? defaultComponents.Text,
    Badge: overrides.Badge ?? defaultComponents.Badge,
    Alert: overrides.Alert ?? defaultComponents.Alert,
    KeyValue: overrides.KeyValue ?? defaultComponents.KeyValue,
    PanelFallback: overrides.PanelFallback ?? defaultComponents.PanelFallback,
    Panel: overrides.Panel ?? defaultComponents.Panel,
  };
}

const AdaptiveContext = createContext<AdaptiveConfig | null>(null);

/**
 * Makes the browser client, host components and error handling available to `FeatureSlot`s
 * below it. A client component; a Next.js server component can render it directly with
 * serializable props (`endpoint`, `panelErrors`) and host `components` exported from a
 * `'use client'` module.
 */
export function AdaptiveProvider({
  client,
  endpoint,
  components,
  formatValue = defaultFormatValue,
  panelErrors = 'fallback',
  onError = warn,
  children,
}: AdaptiveProviderProps): ReactNode {
  // A stable client per endpoint when the host passes none (createBrowserClient validates it).
  const ownClient = useMemo(
    () => (client ? null : createBrowserClient(endpoint === undefined ? {} : { endpoint })),
    [client, endpoint],
  );
  const activeClient: AdaptiveBrowserClient | null = client ?? ownClient;
  const merged = useMemo(() => mergeComponents(components), [components]);
  const config = useMemo(
    () =>
      activeClient === null
        ? null
        : { client: activeClient, components: merged, formatValue, panelErrors, onError },
    [activeClient, merged, formatValue, panelErrors, onError],
  );
  return <AdaptiveContext value={config}>{children}</AdaptiveContext>;
}

/** The provider's configuration, or `null` outside an `AdaptiveProvider`. */
export function useAdaptiveConfig(): AdaptiveConfig | null {
  return use(AdaptiveContext);
}
