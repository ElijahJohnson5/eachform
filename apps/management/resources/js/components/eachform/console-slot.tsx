import { EachformProvider, FeatureSlot } from '@eachform/react';
import type { JsonObject } from '@eachform/react';
import { usePage } from '@inertiajs/react';
import type { ReactNode } from 'react';

import { consoleComponents } from '@/components/eachform/console-components.tsx';
import type { SharedProps } from '@/types/index.ts';

/**
 * The Console's own features, on an organization's pages (DF-7): one provider for the page,
 * posting to the organization's slot route. Only there while the server shares an endpoint, that
 * is while Console features are on and the user belongs to the organization; otherwise the page
 * renders exactly as it does without Eachform.
 */
export function ConsoleEachform({ children }: { children: ReactNode }) {
  const endpoint = usePage<SharedProps>().props.eachform?.slotEndpoint;
  if (endpoint === undefined) return children;
  return (
    <EachformProvider endpoint={endpoint} components={consoleComponents}>
      {children}
    </EachformProvider>
  );
}

/**
 * One slot of the Console, filled by the organization's installed features. Its default is
 * nothing: with features off, the runtime down or no feature installed, the page is unchanged.
 */
export function ConsoleSlot({
  name,
  context,
  className,
}: {
  name: string;
  context: JsonObject;
  className?: string;
}) {
  const shared = usePage<SharedProps>().props.eachform;
  if (shared === undefined || shared === null) return null;
  return (
    <div data-testid={`slot-${name}`} className={className ?? 'grid gap-4 empty:hidden'}>
      <FeatureSlot name={name} context={context} />
    </div>
  );
}
