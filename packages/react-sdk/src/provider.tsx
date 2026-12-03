'use client';

import { createContext, use, useMemo } from 'react';
import type { ReactNode } from 'react';

import { createBrowserClient } from './client.ts';
import type { AdaptiveBrowserClient } from './client.ts';
import { defaultComponents } from './components.tsx';
import type { HostComponents } from './components.tsx';
import type { AdaptiveErrorEvent } from './events.ts';
import { defaultFormatValue } from './render.tsx';
import type { ValueFormatter } from './render.tsx';

export type { AdaptiveErrorEvent, AdaptiveErrorKind } from './events.ts';

/** What to show in place of a panel that is invalid or failed to render. */
export type PanelErrorDisplay = 'fallback' | 'hide';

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
    Form: overrides.Form ?? defaultComponents.Form,
    Checkbox: overrides.Checkbox ?? defaultComponents.Checkbox,
    Input: overrides.Input ?? defaultComponents.Input,
    Select: overrides.Select ?? defaultComponents.Select,
    List: overrides.List ?? defaultComponents.List,
    ListItem: overrides.ListItem ?? defaultComponents.ListItem,
    Button: overrides.Button ?? defaultComponents.Button,
    ConfirmDialog: overrides.ConfirmDialog ?? defaultComponents.ConfirmDialog,
    SubmitStatus: overrides.SubmitStatus ?? defaultComponents.SubmitStatus,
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
