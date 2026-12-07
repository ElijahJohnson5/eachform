import { Link } from '@inertiajs/react';
import { ShieldCheckIcon } from 'lucide-react';

import { ApprovalDialog } from '@/components/approval-dialog.tsx';
import {
  BuildStateBadge,
  Digest,
  EmptyState,
  EvidenceBadges,
  PageHeader,
  RelativeTime,
  Section,
  StateLabel,
} from '@/components/common.tsx';
import { DraftUpload } from '@/components/draft-upload.tsx';
import { ConsoleSlot } from '@/components/eachform/console-slot.tsx';
import { FeatureNotes } from '@/components/feature-notes.tsx';
import type { FeatureNote } from '@/components/feature-notes.tsx';
import { TechnicalDetails } from '@/components/status.tsx';
import { TenantStatusList } from '@/components/tenant-status.tsx';
import type { TenantStatus } from '@/components/tenant-status.tsx';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { formatBytes, plural, shortId } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import { featureName, madeBy, tenantName } from '@/lib/vocabulary.ts';
import type {
  AppRef,
  BuildState,
  BuildTarget,
  Evidence,
  Feature,
  OrgContext,
  TenantRef,
} from '@/types/index.ts';

interface DraftRow {
  revision: number;
  sourceDigest: string;
  fileCount: number;
  sourceSize: number;
  author: string | null;
  createdAt: string;
}

interface BuildRow {
  id: string;
  state: BuildState;
  revision: number | null;
  environment: string | null;
  attempts: number;
  artifactDigest: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface ReleaseRow {
  digest: string;
  version: string;
  buildRunId: string;
  revision: number | null;
  sourceDigest: string;
  contractDigest: string;
  permissions: string[];
  collections: string[];
  hooks: string[];
  approved: boolean;
  approvedBy: string | null;
  approvedAt: string | null;
  createdAt: string;
  evidence: Evidence;
}

interface Props {
  org: OrgContext;
  app: AppRef;
  feature: Feature;
  drafts: DraftRow[];
  builds: BuildRow[];
  releases: ReleaseRow[];
  environments: BuildTarget[];
  tenants: TenantStatus[];
  /** The tenant that made the feature in Studio (ADR-0033); `null` for yours. */
  madeBy: TenantRef | null;
  /** Internal notes your organization's own Console pages added, newest first. */
  notes: FeatureNote[];
  /** The Console's own Eachform slot route (DF-1 spike); `null` while features are off. */
}

export default function Show({
  org,
  app,
  feature,
  drafts,
  builds,
  releases,
  environments,
  tenants,
  madeBy: maker,
  notes,
}: Props) {
  const previewEnv = environments.find((environment) => environment.hasActiveContract)?.name;
  // A tenant's own feature is published from Studio through the publish policy, not approved here.
  const awaiting = maker === null ? releases.filter((release) => !release.approved).length : 0;
  const waiting = tenants.filter((status) => status.waiting !== null).length;
  const name = featureName(feature.slug, feature.display_name);
  return (
    <AppLayout
      org={org}
      app={app}
      title={name}
      crumbs={[{ label: 'Features', href: routes.features(org.slug, app.slug) }, { label: name }]}
    >
      <PageHeader
        title={name}
        description={
          maker === null
            ? 'Where this feature stands for each tenant, then the releases you built and the drafts they came from.'
            : `${tenantName(maker)} made this feature in Studio. Only they can use it; they publish it through your publish policy, and what needs your review waits under Reviews.`
        }
        meta={
          <>
            {maker !== null && <StateLabel tone="idle">{madeBy(maker)}</StateLabel>}
            <code className="text-graphite">{feature.slug}</code>
            {waiting > 0 && <StateLabel tone="warn">{waiting} waiting for review</StateLabel>}
            {awaiting > 0 && (
              <StateLabel tone="busy">{plural(awaiting, 'release')} to approve</StateLabel>
            )}
          </>
        }
      />

      <ConsoleSlot
        name="feature.details.sidebar"
        context={{ app: app.slug, feature: feature.slug }}
      />

      <Section
        title="Tenants"
        description="Live means the tenant’s people see this revision now. Waiting for review links to the request."
      >
        <TenantStatusList org={org.slug} app={app.slug} tenants={tenants} />
      </Section>

      <FeatureNotes notes={notes} />

      <Section
        title="Releases"
        description="What you built, with its test evidence. Approving a release lets you offer it to tenants or install it."
      >
        {releases.length === 0 ? (
          <EmptyState title="No artifacts yet">A succeeded build produces one.</EmptyState>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Version</TableHead>
                <TableHead>Draft</TableHead>
                <TableHead>Evidence</TableHead>
                <TableHead>Approval</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {releases.map((release) => (
                <TableRow key={release.digest}>
                  <TableCell className="font-mono font-bold">{release.version}</TableCell>
                  <TableCell className="font-mono">
                    {release.revision === null ? '—' : `r${release.revision}`}
                  </TableCell>
                  <TableCell>
                    <EvidenceBadges evidence={release.evidence} />
                  </TableCell>
                  <TableCell className="text-sm">
                    {release.approved ? (
                      <span className="grid gap-0.5">
                        <span className="inline-flex items-center gap-1.5 font-semibold text-seal-ink">
                          <ShieldCheckIcon className="size-4" aria-hidden />
                          approved
                        </span>
                        <span className="text-xs text-graphite">
                          {release.approvedBy ?? 'unknown'},{' '}
                          <RelativeTime value={release.approvedAt} />
                        </span>
                      </span>
                    ) : (
                      <StateLabel tone="idle">
                        {maker === null ? 'not approved' : 'built from Studio'}
                      </StateLabel>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-3 text-sm">
                      <Link
                        href={routes.build(org.slug, app.slug, release.buildRunId)}
                        className="text-graphite hover:text-ink"
                      >
                        Build
                      </Link>
                      <Link
                        href={routes.artifactPreview(
                          org.slug,
                          app.slug,
                          release.digest,
                          previewEnv,
                        )}
                        className="text-graphite hover:text-ink"
                      >
                        Preview
                      </Link>
                      {!release.approved && org.can.approve && maker === null && (
                        <ApprovalDialog
                          org={org.slug}
                          app={app.slug}
                          target={{
                            buildRunId: release.buildRunId,
                            digest: release.digest,
                            version: release.version,
                            feature: feature.slug,
                            permissions: release.permissions,
                            collections: release.collections,
                            hooks: release.hooks,
                          }}
                        />
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {releases.length > 0 && (
          <TechnicalDetails>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 text-xs">
              {releases.map((release) => (
                <div key={release.digest} className="contents">
                  <dt className="font-mono font-semibold">{release.version}</dt>
                  <dd className="grid gap-0.5">
                    <Digest value={release.digest} />
                    <span className="text-graphite">
                      built against contract <Digest value={release.contractDigest} copy={false} />
                    </span>
                  </dd>
                </div>
              ))}
            </dl>
          </TechnicalDetails>
        )}
      </Section>

      <div className="grid items-start gap-6 xl:grid-cols-2">
        <Section
          title="Builds"
          description="Run in the isolated build worker against an environment's active contract."
        >
          {builds.length === 0 ? (
            <EmptyState title="No builds">Open a draft to start one.</EmptyState>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Build</TableHead>
                  <TableHead>State</TableHead>
                  <TableHead>Draft, target</TableHead>
                  <TableHead>Queued</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {builds.map((build) => (
                  <TableRow key={build.id}>
                    <TableCell>
                      <Link
                        href={routes.build(org.slug, app.slug, build.id)}
                        className="font-mono text-[0.8rem] font-semibold hover:underline hover:underline-offset-4"
                      >
                        {shortId(build.id)}
                      </Link>
                    </TableCell>
                    <TableCell>
                      <BuildStateBadge state={build.state} />
                      {build.attempts > 1 && (
                        <span className="ml-1.5 text-xs text-graphite">
                          attempt {build.attempts}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="text-sm">
                      <span className="font-mono">
                        {build.revision === null ? '—' : `r${build.revision}`}
                      </span>
                      <span className="text-graphite"> for </span>
                      <span className="font-mono">{build.environment ?? '—'}</span>
                    </TableCell>
                    <TableCell className="text-sm">
                      <RelativeTime value={build.createdAt} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Section>

        <Section
          title="Drafts"
          description={
            maker === null
              ? 'Each push of different source is a new revision.'
              : `${tenantName(maker)} drafts this feature in Studio; you see the builds it publishes.`
          }
        >
          {drafts.length === 0 ? (
            <EmptyState title={maker === null ? 'No drafts' : 'No drafts here'} />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Revision</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead>Pushed</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {drafts.map((draft) => (
                  <TableRow key={draft.revision}>
                    <TableCell>
                      <Link
                        href={routes.draft(org.slug, app.slug, feature.slug, draft.revision)}
                        className="font-mono font-bold hover:underline hover:underline-offset-4"
                      >
                        r{draft.revision}
                      </Link>
                    </TableCell>
                    <TableCell className="text-sm">
                      {plural(draft.fileCount, 'file')}, {formatBytes(draft.sourceSize)}
                    </TableCell>
                    <TableCell className="text-sm">
                      <RelativeTime value={draft.createdAt} />
                      <span className="block text-xs text-graphite">{draft.author ?? '—'}</span>
                    </TableCell>
                    <TableCell>
                      <div className="flex justify-end gap-3 text-sm">
                        {draft.revision > 1 && (
                          <Link
                            href={routes.diff(org.slug, app.slug, feature.slug, draft.revision)}
                            className="text-graphite hover:text-ink"
                          >
                            Diff
                          </Link>
                        )}
                        <Link
                          href={routes.draftPreview(
                            org.slug,
                            app.slug,
                            feature.slug,
                            draft.revision,
                          )}
                          className="text-graphite hover:text-ink"
                        >
                          Preview
                        </Link>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Section>
      </div>

      {/* Only its tenant changes a feature it made (pushes to a Studio id are refused). */}
      {org.can.pushDrafts && maker === null && (
        <Section
          title="Upload a new revision"
          description="Choose the feature's source directory; unchanged source is not a new revision."
        >
          <div className="max-w-xl">
            <DraftUpload org={org.slug} app={app.slug} feature={feature.slug} />
          </div>
        </Section>
      )}
    </AppLayout>
  );
}
