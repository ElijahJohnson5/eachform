'use client';

import { createContext, use, useMemo } from 'react';
import type { ReactNode } from 'react';

import { createBrowserClient } from './client.ts';
import type { EachformBrowserClient } from './client.ts';
import { defaultComponents } from './components.tsx';
import type { HostComponents } from './components.tsx';
import type { EachformErrorEvent } from './events.ts';
import { defaultFormatValue } from './render.tsx';
import type { EntityHref, ValueFormatter } from './render.tsx';

export type { EachformErrorEvent, EachformErrorKind } from './events.ts';

/** What to show in place of a panel that is invalid or failed to render. */
export type PanelErrorDisplay = 'fallback' | 'hide';

export interface EachformProviderProps {
  /**
   * Browser client from `createBrowserClient()`. Optional: without it the provider creates one
   * for {@link endpoint}, so a server component can render the provider with serializable props
   * only. If you pass one, create it once (module scope), not during render: a new client
   * identity makes every `FeatureSlot` fetch again.
   */
  readonly client?: EachformBrowserClient;
  /**
   * Same-origin path of the host's slot route, used when no `client` is given. Default
   * `/api/eachform/slots`.
   */
  readonly endpoint?: string;
  /** Host adapters; any component left out uses the default semantic-HTML adapter. */
  readonly components?: Partial<HostComponents>;
  /** Display formatting for bound and literal values (default: {@link defaultFormatValue}). */
  readonly formatValue?: ValueFormatter;
  /**
   * The host's URL for an entity a feature references (ADR-0035), e.g. `(entity, id) => entity
   * === 'job' ? `/jobs/${encodeURIComponent(id)}` : undefined`. The id is untrusted: encode it.
   * Without it, references show their names as plain text.
   */
  readonly entityHref?: EntityHref;
  /** Default for `FeatureSlot`'s `panelErrors` (default `'fallback'`). */
  readonly panelErrors?: PanelErrorDisplay;
  /** Called for every slot or panel failure. Defaults to a `console.warn` without data values. */
  readonly onError?: (event: EachformErrorEvent) => void;
  readonly children?: ReactNode;
}

export interface EachformConfig {
  readonly client: EachformBrowserClient;
  readonly components: HostComponents;
  readonly formatValue: ValueFormatter;
  readonly entityHref?: EntityHref;
  readonly panelErrors: PanelErrorDisplay;
  readonly onError: (event: EachformErrorEvent) => void;
}

function warn(event: EachformErrorEvent): void {
  const ids = [event.feature, event.panelId, event.diagnosticId].filter(Boolean).join(' ');
  console.warn(
    `[eachform] ${event.kind} in slot ${event.slot}${ids ? ` (${ids})` : ''}: ${event.message}`,
  );
}

/** Defaults overridden by every host adapter that is actually provided (`undefined` is ignored). */
export function mergeComponents(overrides: Partial<HostComponents> | undefined): HostComponents {
  if (!overrides) return defaultComponents;
  return {
    Stack: overrides.Stack ?? defaultComponents.Stack,
    Columns: overrides.Columns ?? defaultComponents.Columns,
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
    DateInput: overrides.DateInput ?? defaultComponents.DateInput,
    DateTimeInput: overrides.DateTimeInput ?? defaultComponents.DateTimeInput,
    MoneyInput: overrides.MoneyInput ?? defaultComponents.MoneyInput,
    TextArea: overrides.TextArea ?? defaultComponents.TextArea,
    ReferenceSelect: overrides.ReferenceSelect ?? defaultComponents.ReferenceSelect,
    List: overrides.List ?? defaultComponents.List,
    ListItem: overrides.ListItem ?? defaultComponents.ListItem,
    Link: overrides.Link ?? defaultComponents.Link,
    Button: overrides.Button ?? defaultComponents.Button,
    ConfirmDialog: overrides.ConfirmDialog ?? defaultComponents.ConfirmDialog,
    SubmitStatus: overrides.SubmitStatus ?? defaultComponents.SubmitStatus,
    Summary: overrides.Summary ?? defaultComponents.Summary,
    Board: overrides.Board ?? defaultComponents.Board,
    Reveal: overrides.Reveal ?? defaultComponents.Reveal,
    Breadcrumbs: overrides.Breadcrumbs ?? defaultComponents.Breadcrumbs,
    Notice: overrides.Notice ?? defaultComponents.Notice,
  };
}

const EachformContext = createContext<EachformConfig | null>(null);

/**
 * Makes the browser client, host components and error handling available to `FeatureSlot`s
 * below it. A client component; a Next.js server component can render it directly with
 * serializable props (`endpoint`, `panelErrors`) and host `components` exported from a
 * `'use client'` module.
 */
export function EachformProvider({
  client,
  endpoint,
  components,
  formatValue = defaultFormatValue,
  entityHref,
  panelErrors = 'fallback',
  onError = warn,
  children,
}: EachformProviderProps): ReactNode {
  // A stable client per endpoint when the host passes none (createBrowserClient validates it).
  const ownClient = useMemo(
    () => (client ? null : createBrowserClient(endpoint === undefined ? {} : { endpoint })),
    [client, endpoint],
  );
  const activeClient: EachformBrowserClient | null = client ?? ownClient;
  const merged = useMemo(() => mergeComponents(components), [components]);
  const config = useMemo(
    () =>
      activeClient === null
        ? null
        : {
            client: activeClient,
            components: merged,
            formatValue,
            ...(entityHref === undefined ? {} : { entityHref }),
            panelErrors,
            onError,
          },
    [activeClient, merged, formatValue, entityHref, panelErrors, onError],
  );
  return <EachformContext value={config}>{children}</EachformContext>;
}

/** The provider's configuration, or `null` outside an `EachformProvider`. */
export function useEachformConfig(): EachformConfig | null {
  return use(EachformContext);
}
