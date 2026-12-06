import { Digest, RelativeTime, StateLabel } from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
import { InstallDialog } from '@/components/install-dialog.tsx';
import type { Installable } from '@/components/install-dialog.tsx';
import { ReasonDialog } from '@/components/reason-dialog.tsx';
import { TechnicalDetails } from '@/components/status.tsx';
import { Button } from '@/components/ui/button';
import { shortDigest } from '@/lib/format.ts';
import { capitalize, grantsSentence, humanize, list, permissionPhrase } from '@/lib/vocabulary.ts';
import type { Vocabulary } from '@/types/index.ts';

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
  /** Who turned it off (ADR-0043): the tenant in Studio, or the provider (`who`, by name). */
  turnedOff: { by: 'tenant' | 'provider'; at: string | null; who: string | null } | null;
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
      ? {
          label: 'Turned off',
          tone: 'idle',
          detail: 'Its pages and guards are gone for them; its records are kept.',
        }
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
  feature,
  action,
  canInstall,
  installable,
  vocabulary,
  tenantMade = false,
}: {
  cell: Cell;
  /** The tenant's and the feature's names, as the page shows them. */
  tenant: string;
  feature: string;
  action: string;
  canInstall: boolean;
  installable: Installable[];
  vocabulary: Vocabulary;
  /** A feature the tenant made in Studio (ADR-0033): only they publish and restore it. */
  tenantMade?: boolean;
}) {
  const state = installState(cell);
  const offByTenant = cell.desiredState === 'disabled' && cell.turnedOff?.by === 'tenant';
  const binding = { field: 'expected_artifact', value: cell.artifactDigest };
  return (
    <div className="grid gap-2.5">
      <div className="grid gap-0.5">
        <StateLabel tone={state.tone}>{state.label}</StateLabel>
        <p className="text-sm text-pretty text-graphite">{state.detail}</p>
        {cell.desiredState === 'disabled' && cell.turnedOff !== null && (
          <TurnedOffBy turnedOff={cell.turnedOff} tenant={tenant} />
        )}
      </div>
      <p className="font-semibold">Version {cell.version}</p>
      <ul className="grid gap-1 text-[0.85rem] text-pretty">
        <li className={cell.grants.length === 0 ? 'text-graphite' : undefined}>
          {grantsSentence(cell.grants)}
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
      <TechnicalDetails className="text-xs">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs">
          <dt className="text-graphite">Artifact</dt>
          <dd className="min-w-0">
            <Digest value={cell.artifactDigest} />
          </dd>
          {cell.grants.map((grant) => (
            <GrantDetail key={grant} grant={grant} description={vocabulary.permissions[grant]} />
          ))}
        </dl>
      </TechnicalDetails>
      {canInstall && (
        <div className="flex flex-wrap gap-1.5 border-t border-rule/70 pt-2.5">
          {!tenantMade && (
            <InstallDialog
              action={action}
              tenant={tenant}
              feature={feature}
              installable={installable}
              vocabulary={vocabulary}
              current={{
                artifactDigest: cell.artifactDigest,
                grants: cell.grants,
                collections: cell.collections,
              }}
              label="Change"
            />
          )}
          {cell.desiredState === 'disabled' && !offByTenant && (
            <ReasonDialog
              trigger={<Button size="xs">Turn back on</Button>}
              title={`Turn ${feature} back on for ${tenant}`}
              description={`They get version ${cell.version} again with the next generation, with the records they kept. It must still be approved, fit the app’s contract, and find its place on the page free.`}
              action={`${action}/enable`}
              submitLabel="Turn back on"
              binding={binding}
            />
          )}
          {offByTenant && (
            <ReasonDialog
              trigger={
                <Button size="xs" variant="outline" className="ml-auto">
                  Keep it off yourself
                </Button>
              }
              title={`Keep ${feature} off for ${tenant}`}
              description={`${tenant} turned it off in Studio and can turn it on again there. If you keep it off, the turn-off becomes yours: only your team can turn it on again, and ${tenant} sees that you did.`}
              action={`${action}/disable`}
              submitLabel="Keep it off"
              destructive
              binding={binding}
            />
          )}
          {!tenantMade && cell.previousArtifact !== null && (
            <ReasonDialog
              trigger={
                <Button size="xs" variant="outline">
                  Roll back
                </Button>
              }
              title={`Roll ${tenant} back to their previous ${feature}`}
              description={`They go back from version ${cell.version} to the revision they ran before it. Records saved since stay, and a turned-off installation stays off.`}
              action={`${action}/rollback`}
              submitLabel="Roll back"
              binding={binding}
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
              description={
                tenantMade
                  ? `${tenant} made this in Studio. Version ${cell.version} stops for them with the next generation and its records are kept; only your team can turn it on again.`
                  : `Version ${cell.version}’s pages and guards stop for them with the next generation. Turning off a required compliance guard changes your policy: say why.`
              }
              action={`${action}/disable`}
              submitLabel="Turn off"
              destructive
              binding={binding}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** Who turned it off and when: the tenant's own admin in Studio, or someone at the provider. */
function TurnedOffBy({
  turnedOff,
  tenant,
}: {
  turnedOff: NonNullable<Cell['turnedOff']>;
  tenant: string;
}) {
  return (
    <p className="text-sm text-pretty" data-testid="turned-off-by" data-by={turnedOff.by}>
      {turnedOff.by === 'tenant' ? (
        <>
          <span className="font-semibold">Turned off by {tenant} in Studio</span>{' '}
          <RelativeTime value={turnedOff.at} />. They turn it on again there.
        </>
      ) : (
        <>
          <span className="font-semibold">Turned off by {turnedOff.who ?? 'your team'}</span>{' '}
          <RelativeTime value={turnedOff.at} />. Only your team can turn it on again.
        </>
      )}
    </p>
  );
}

/** One granted permission: what it lets the feature do, the host's words, and its id. */
function GrantDetail({ grant, description }: { grant: string; description: string | undefined }) {
  return (
    <>
      <dt className="text-graphite">{capitalize(permissionPhrase(grant))}</dt>
      <dd className="min-w-0">
        {description !== undefined && <span className="block text-ink">{description}</span>}
        <code className="font-mono text-graphite">{grant}</code>
      </dd>
    </>
  );
}
