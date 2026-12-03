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
import type {
  AppRef,
  BuildState,
  BuildTarget,
  Evidence,
  Feature,
  OrgContext,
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
}

export default function Show({ org, app, feature, drafts, builds, releases, environments }: Props) {
  const previewEnv = environments.find((environment) => environment.hasActiveContract)?.name;
  const awaiting = releases.filter((release) => !release.approved).length;
  return (
    <AppLayout org={org} app={app} title={feature.slug} crumbs={[{ label: feature.slug }]}>
      <PageHeader
        title={<span className="font-mono tracking-[-0.03em]">{feature.slug}</span>}
        description="Source is pushed as immutable drafts, built in isolation into artifacts, and approved by digest before anyone can install it."
        meta={
          <>
            <span className="text-graphite">
              {plural(drafts.length, 'draft')}, {plural(builds.length, 'build')},{' '}
              {plural(releases.length, 'artifact')}
            </span>
            {awaiting > 0 && <StateLabel tone="busy">{awaiting} awaiting approval</StateLabel>}
          </>
        }
      />

      <Section
        title="Releases"
        description="Artifacts with their test evidence. Approval signs one exact digest."
      >
        {releases.length === 0 ? (
          <EmptyState title="No artifacts yet">A succeeded build produces one.</EmptyState>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Version</TableHead>
                <TableHead>Artifact</TableHead>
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
                  <TableCell>
                    <Digest value={release.digest} />
                  </TableCell>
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
                      <StateLabel tone="idle">not approved</StateLabel>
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
                      {!release.approved && org.can.approve && (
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

        <Section title="Drafts" description="Each push of different source is a new revision.">
          {drafts.length === 0 ? (
            <EmptyState title="No drafts" />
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
                    <TableCell>
                      <Digest value={draft.sourceDigest} copy={false} />
                      <span className="block text-xs text-graphite">
                        {plural(draft.fileCount, 'file')}, {formatBytes(draft.sourceSize)}
                      </span>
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

      {org.can.pushDrafts && (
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
