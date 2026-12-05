import { Digest, RelativeTime, StateLabel } from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
import { InstallDialog } from '@/components/install-dialog.tsx';
import type { Installable } from '@/components/install-dialog.tsx';
import { ReasonDialog } from '@/components/reason-dialog.tsx';
import { Button } from '@/components/ui/button';
import { shortDigest } from '@/lib/format.ts';
import { featureName, humanize, list } from '@/lib/vocabulary.ts';

/** One tenant's installation of one feature (src/http/handlers/installations.rs `Cell`). */
export interface Cell {
  tenant: string;
  feature: string;
  artifactDigest: string;
  version: string;
  previousArtifact: string | null;
  grants: string[];
  collections: string[];
  desiredState: 'enabled' | 'disabled';
  observedGeneration: number | null;
  observedArtifact: string | null;
  observedAt: string | null;
  changedAt: string;
  carriedBy: number | null;
}

/** What the tenant has, in the words the rest of the Console uses (INSTALL_STATES). */
export function installState(cell: Cell): { label: string; tone: Tone; detail: string } {
  if (cell.carriedBy === null)
    return {
      label: 'Waiting to be published',
      tone: 'warn',
      detail: 'The change is saved; the next generation carries it to your runtimes.',
    };
  const reached = (cell.observedGeneration ?? 0) >= cell.carriedBy;
  if (cell.desiredState === 'disabled') {
    return cell.observedArtifact === null || reached
      ? { label: 'Turned off', tone: 'idle', detail: 'Its pages and guards are gone for them.' }
      : {
          label: 'Turning off',
          tone: 'busy',
          detail: `Off from generation ${cell.carriedBy}, which your runtimes haven’t run yet.`,
        };
  }
  if (cell.observedArtifact === cell.artifactDigest && reached)
    return { label: 'Live', tone: 'ok', detail: 'Your runtimes run exactly this revision.' };
  return {
    label: 'Deploying',
    tone: 'busy',
    detail: `In generation ${cell.carriedBy}, which your runtimes haven’t run yet.`,
  };
}

/** The installation as sentences, with the actions a publisher can take on it. */
export function InstallCell({
  cell,
  tenant,
  action,
  canInstall,
  installable,
}: {
  cell: Cell;
  tenant: string;
  action: string;
  canInstall: boolean;
  installable: Installable[];
}) {
  const state = installState(cell);
  const feature = featureName(cell.feature);
  return (
    <div className="grid gap-2.5">
      <div className="grid gap-0.5">
        <StateLabel tone={state.tone}>{state.label}</StateLabel>
        <p className="text-sm text-pretty text-graphite">{state.detail}</p>
      </div>
      <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="font-semibold">Version {cell.version}</span>
        <span className="text-xs text-graphite">
          <Digest value={cell.artifactDigest} />
        </span>
      </p>
      <ul className="grid gap-1 text-[0.85rem] text-pretty">
        <li>
          {cell.grants.length === 0 ? (
            <span className="text-graphite">Reads nothing from your app.</span>
          ) : (
            <>
              Can use <span className="font-medium">{list(cell.grants)}</span>.
            </>
          )}
        </li>
        {cell.collections.length > 0 && (
          <li>
            Keeps its own {list(cell.collections.map((name) => humanize(name).toLowerCase()))}{' '}
            records.
          </li>
        )}
        <li className="text-graphite">
          Changed <RelativeTime value={cell.changedAt} />
          {cell.carriedBy !== null && ` in generation ${cell.carriedBy}`}.{' '}
          {cell.observedGeneration === null ? (
            'No runtime has reported it yet.'
          ) : (
            <span title={cell.observedArtifact ?? undefined}>
              Runtimes run generation {cell.observedGeneration}
              {cell.observedArtifact !== null &&
                cell.observedArtifact !== cell.artifactDigest &&
                ` (${shortDigest(cell.observedArtifact)})`}
              , reported <RelativeTime value={cell.observedAt} />.
            </span>
          )}
        </li>
      </ul>
      {canInstall && (
        <div className="flex flex-wrap gap-1.5 border-t border-rule/70 pt-2.5">
          <InstallDialog
            action={action}
            tenant={cell.tenant}
            feature={cell.feature}
            installable={installable}
            current={{
              artifactDigest: cell.artifactDigest,
              grants: cell.grants,
              collections: cell.collections,
            }}
            label={cell.desiredState === 'disabled' ? 'Turn back on' : 'Change'}
          />
          {cell.previousArtifact !== null && (
            <ReasonDialog
              trigger={
                <Button size="xs" variant="outline">
                  Roll back
                </Button>
              }
              title={`Roll ${tenant} back to their previous ${feature}`}
              description={`Back to ${shortDigest(cell.previousArtifact)}, published as a new, higher generation. Records saved since stay, and a turned-off installation stays off.`}
              action={`${action}/rollback`}
              submitLabel="Roll back"
            />
          )}
          {cell.desiredState === 'enabled' && (
            <ReasonDialog
              trigger={
                <Button size="xs" variant="destructive" className="ml-auto">
                  Turn off
                </Button>
              }
              title={`Turn ${feature} off for ${tenant}`}
              description="Its pages and guards leave the next generation. Turning off a required compliance guard changes your policy: say why."
              action={`${action}/disable`}
              submitLabel="Turn off"
              destructive
            />
          )}
        </div>
      )}
    </div>
  );
}
