'use client';

import type { ReactNode } from 'react';

import type { HostComponents } from './components.tsx';
import { FeatureSlot } from './feature-slot.tsx';
import type { FeatureSlotProps } from './feature-slot.tsx';
import { EachformProvider } from './provider.tsx';
import type { EachformErrorEvent, PanelErrorDisplay } from './provider.tsx';
import type { ValueFormatter } from './render.tsx';

export interface EachformSlotProps extends FeatureSlotProps {
  /** Same-origin path of the host's slot route. Default `/api/eachform/slots`. */
  readonly endpoint?: string;
  /**
   * Host adapters, including the per-panel `Panel` wrapper. From a server component, pass an
   * object exported by a `'use client'` module (functions cannot cross the server/client
   * boundary otherwise).
   */
  readonly components?: Partial<HostComponents>;
  /** Display formatting (default: `defaultFormatValue`). Client modules only. */
  readonly formatValue?: ValueFormatter;
  /** Called for every slot or panel failure (default: `console.warn`). Client modules only. */
  readonly onError?: (event: EachformErrorEvent) => void;
  /** Default `'fallback'`. */
  readonly panelErrors?: PanelErrorDisplay;
}

/**
 * Provider and `FeatureSlot` in one client component, so a Next.js App Router server component
 * renders feature panels without a host-written `'use client'` wrapper:
 *
 * ```tsx
 * // app/jobs/[id]/page.tsx (server component)
 * import { EachformSlot } from '@eachform/react';
 * import { hostComponents } from '../../ui/eachform-components.tsx'; // 'use client' module
 *
 * <EachformSlot name="job.details.sidebar" context={{ jobId: job.id }} components={hostComponents} />
 * ```
 *
 * Every prop it needs is serializable; the browser client is created inside, once per endpoint.
 * Use `EachformProvider` with several `FeatureSlot`s when one page has many slots.
 */
export function EachformSlot({
  endpoint,
  components,
  formatValue,
  onError,
  panelErrors,
  ...slot
}: EachformSlotProps): ReactNode {
  return (
    <EachformProvider
      {...(endpoint === undefined ? {} : { endpoint })}
      {...(components === undefined ? {} : { components })}
      {...(formatValue === undefined ? {} : { formatValue })}
      {...(onError === undefined ? {} : { onError })}
      {...(panelErrors === undefined ? {} : { panelErrors })}
    >
      <FeatureSlot {...slot} />
    </EachformProvider>
  );
}
