'use client';

import { createContext, use, useMemo } from 'react';
import type { ReactNode } from 'react';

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
   * Browser client from `createBrowserClient()`. Create it once (module scope), not during
   * render: a new client identity makes every `FeatureSlot` fetch again.
   */
  readonly client: AdaptiveBrowserClient;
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
  };
}

const AdaptiveContext = createContext<AdaptiveConfig | null>(null);

export function AdaptiveProvider({
  client,
  components,
  formatValue = defaultFormatValue,
  panelErrors = 'fallback',
  onError = warn,
  children,
}: AdaptiveProviderProps): ReactNode {
  const merged = useMemo(() => mergeComponents(components), [components]);
  const config = useMemo(
    () => ({ client, components: merged, formatValue, panelErrors, onError }),
    [client, merged, formatValue, panelErrors, onError],
  );
  return <AdaptiveContext value={config}>{children}</AdaptiveContext>;
}

/** The provider's configuration, or `null` outside an `AdaptiveProvider`. */
export function useAdaptiveConfig(): AdaptiveConfig | null {
  return use(AdaptiveContext);
}
