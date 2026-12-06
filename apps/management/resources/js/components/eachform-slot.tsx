import { EachformProvider, FeatureSlot } from '@eachform/react';
import type { JsonObject } from '@eachform/react';

/** Where the Console's own Eachform slot route is (DF-1 spike); absent while features are off. */
export interface EachformHost {
  slotEndpoint: string;
}

/**
 * One slot of the Console, filled by the organization's installed features through the Console's
 * own host route. The default is nothing: with features off, the runtime down or no feature
 * installed, the page looks exactly as it does without Eachform.
 */
export function ConsoleSlot({
  host,
  name,
  context,
}: {
  host: EachformHost | null;
  name: string;
  context: JsonObject;
}) {
  if (host === null) return null;
  return (
    <EachformProvider endpoint={host.slotEndpoint}>
      <div data-testid={`slot-${name}`}>
        <FeatureSlot name={name} context={context} />
      </div>
    </EachformProvider>
  );
}
