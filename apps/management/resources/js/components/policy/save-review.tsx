import { Link } from '@inertiajs/react';
import { LoaderIcon, ShieldCheckIcon } from 'lucide-react';

import { FieldError, RelativeTime } from '@/components/common.tsx';
import { OutcomePill } from '@/components/policy/outcome.tsx';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { plural } from '@/lib/format.ts';
import { OUTCOMES } from '@/lib/policy.ts';
import { routes } from '@/lib/routes.ts';
import { featureName, tenantName } from '@/lib/vocabulary.ts';
import type { SimulationView } from '@/types/policy.ts';

/** "Under this policy, the last 50 requests would have been: …" */
export function simulationSentence(simulation: SimulationView): string {
  const { considered, permit, review, deny } = simulation;
  if (considered === 0) return 'There are no earlier requests here to replay yet.';
  const counts = [
    `${permit} published automatically`,
    `${review} reviewed`,
    `${deny} refused`,
  ].join(', ');
  return `Under this policy, the last ${plural(considered, 'request')} would have been: ${counts}.`;
}

/**
 * The step between editing and saving: what the draft changes, how it would have decided the
 * latest requests (simulated over their recorded facts), then Save. Saving is a decision made in
 * advance for every matching request, so it uses the decision surface.
 */
export function SaveReview({
  open,
  onOpenChange,
  differences,
  simulation,
  simulating,
  error,
  saving,
  nextRevision,
  org,
  app,
  environment,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  differences: string[];
  simulation: SimulationView | null;
  simulating: boolean;
  error: string | undefined;
  saving: boolean;
  nextRevision: number;
  org: string;
  app: string;
  environment: string;
  onSave: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
        <div aria-hidden className="h-1 bg-seal" />
        <div className="grid min-h-0 gap-5 overflow-y-auto p-6">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[1.1rem] font-bold">
              <ShieldCheckIcon aria-hidden className="size-4.5 text-seal" />
              Save the publish policy for {environment}?
            </DialogTitle>
            <DialogDescription className="text-graphite">
              New requests are decided under it from the moment you save. Tenants keep what they run
              today.
            </DialogDescription>
          </DialogHeader>

          <section aria-labelledby="save-changes" className="grid gap-2">
            <h3 id="save-changes" className="text-sm font-bold">
              What changes
            </h3>
            <ul className="grid list-disc gap-1 pl-5 text-sm marker:text-rule-strong">
              {differences.map((line) => (
                <li key={line} className="text-pretty">
                  {line}
                </li>
              ))}
            </ul>
          </section>

          <section
            aria-labelledby="save-simulation"
            aria-busy={simulating}
            className="grid gap-2 rounded-md bg-sunken p-4"
          >
            <h3 id="save-simulation" className="text-sm font-bold">
              What it would have decided
            </h3>
            {simulating || simulation === null ? (
              <p className="flex items-center gap-2 text-sm text-graphite">
                <LoaderIcon aria-hidden className="size-4 motion-safe:animate-spin" />
                Replaying the latest requests under this draft…
              </p>
            ) : (
              <SimulationResult
                simulation={simulation}
                org={org}
                app={app}
                environment={environment}
              />
            )}
          </section>

          <FieldError message={error} />
        </div>
        <DialogFooter className="border-t border-rule bg-sunken/60 px-6 py-4">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Keep editing
          </Button>
          <Button type="button" variant="seal" disabled={saving} onClick={onSave}>
            {saving ? 'Saving…' : `Save as revision ${nextRevision}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SimulationResult({
  simulation,
  org,
  app,
  environment,
}: {
  simulation: SimulationView;
  org: string;
  app: string;
  environment: string;
}) {
  return (
    <div className="grid gap-3 text-sm">
      <p className="text-[0.95rem] text-pretty" data-testid="simulation-summary">
        {simulationSentence(simulation)}
      </p>
      {simulation.considered > 0 && (
        <dl className="grid grid-cols-3 gap-2" aria-label="Simulated outcomes">
          {(['permit', 'review', 'deny'] as const).map((outcome) => (
            <div key={outcome} className="grid gap-1 rounded-md bg-surface px-3 py-2">
              <dt className="text-xs text-graphite">{OUTCOMES[outcome].label}</dt>
              <dd className="text-lg font-bold tabular-nums">{simulation[outcome]}</dd>
            </div>
          ))}
        </dl>
      )}
      {simulation.withoutFacts > 0 && (
        <p className="text-graphite">
          {plural(simulation.withoutFacts, 'request')} couldn’t be classified when it was made, so
          it stays with review whatever the policy says.
        </p>
      )}
      {simulation.considered > 0 &&
        (simulation.changed.length === 0 ? (
          <p className="text-graphite">None of them would have turned out differently.</p>
        ) : (
          <div className="grid gap-1.5">
            <p className="font-semibold">
              {plural(simulation.changed.length, 'request')} would have turned out differently:
            </p>
            <ul className="grid gap-1.5">
              {simulation.changed.map((change) => (
                <li
                  key={change.decision}
                  className="grid gap-1 rounded-md bg-surface px-3 py-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
                >
                  <span className="text-pretty">
                    <Link
                      href={routes.decision(org, app, environment, change.decision)}
                      className="font-semibold underline decoration-rule-strong underline-offset-4"
                    >
                      {tenantName(change.tenant)}’s {featureName(change.feature)} {change.version}
                    </Link>{' '}
                    <span className="text-graphite">
                      {change.kind === 'rollback' ? '(a restore) ' : ''}
                      <RelativeTime value={change.at} />, was{' '}
                      {OUTCOMES[change.recorded].label.toLowerCase()}
                    </span>
                  </span>
                  <OutcomePill outcome={change.simulated} />
                </li>
              ))}
            </ul>
          </div>
        ))}
    </div>
  );
}
