import { TriangleAlertIcon, InfoIcon } from 'lucide-react';

import { CodeBlock } from '@/components/common.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import type { PolicyPageData } from '@/types/policy.ts';

/** The command that registers a catalog with its contract (packages/cli usage). */
export function catalogCommand(app: string, environment: string): string {
  return `eachform contracts push ${app}.contract.json --app ${app} --env ${environment} \\\n  --catalog ${app}.catalog.json`;
}

/**
 * Whether automatic publishing can work here. Without a capability catalog of the active
 * contract no change can be classified, so every request waits for review whatever the policy
 * says: prominent when the policy would publish something, a note otherwise.
 */
export function ReadinessNotice({
  readiness,
  app,
  environment,
  permits,
}: {
  readiness: PolicyPageData['readiness'];
  app: string;
  environment: string;
  /** Whether the draft publishes anything on its own. */
  permits: boolean;
}) {
  if (readiness.contract === null) {
    return (
      <Alert>
        <InfoIcon aria-hidden />
        <AlertTitle>Your app hasn’t uploaded a contract to {environment} yet</AlertTitle>
        <AlertDescription className="grid gap-2.5 text-graphite">
          <p className="text-pretty">
            Tenants can’t build or publish anything here until it does, so this policy has nothing
            to decide yet.
          </p>
          {permits && (
            <>
              <p className="text-pretty">
                To publish anything automatically, push the contract with the capability catalog
                your app exported next to it:
              </p>
              <CodeBlock code={catalogCommand(app, environment)} />
            </>
          )}
        </AlertDescription>
      </Alert>
    );
  }
  if (readiness.catalog !== null) return null;
  return (
    <Alert variant={permits ? 'warning' : 'default'} data-testid="policy-readiness">
      {permits ? <TriangleAlertIcon aria-hidden /> : <InfoIcon aria-hidden />}
      <AlertTitle>
        {permits
          ? `Nothing is published automatically in ${environment} yet`
          : `Before you publish anything automatically in ${environment}`}
      </AlertTitle>
      <AlertDescription className="grid gap-2.5">
        <p className="text-pretty">
          Eachform works out what each change does from your app’s capability catalog, and none is
          registered for the active contract. Until one is, every request waits for your review,
          whatever this policy says.
        </p>
        <p>Register the catalog your app exported with its contract:</p>
        <CodeBlock code={catalogCommand(app, environment)} />
        <p className="text-graphite">
          Your server SDK exports both files. Offer new revisions with{' '}
          <code className="text-[0.85em]">--catalog-digest</code> so tenants’ requests can be
          classified.
        </p>
      </AlertDescription>
    </Alert>
  );
}
