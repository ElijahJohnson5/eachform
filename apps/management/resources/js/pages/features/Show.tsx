import { Link } from '@inertiajs/react';

import { ApprovalDialog } from '@/components/approval-dialog.tsx';
import {
  BuildStateBadge,
  Digest,
  EmptyState,
  EvidenceBadges,
  PageHeader,
  Section,
} from '@/components/common.tsx';
import { DraftUpload } from '@/components/draft-upload.tsx';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { formatBytes, formatTime, shortId } from '@/lib/format.ts';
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
  return (
    <AppLayout org={org} app={app} title={feature.slug} crumbs={[{ label: feature.slug }]}>
      <PageHeader
        title={<span className="font-mono">{feature.slug}</span>}
        description="Drafts are immutable revisions; builds turn one into an artifact; a publisher approves an artifact by digest."
      />

      <Section title="Drafts" description="Each push of different source is a new revision.">
        {drafts.length === 0 ? (
          <EmptyState title="No drafts" />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Revision</TableHead>
                <TableHead>Source digest</TableHead>
                <TableHead>Files</TableHead>
                <TableHead>Author</TableHead>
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
                      className="font-medium hover:underline"
                    >
                      r{draft.revision}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <Digest value={draft.sourceDigest} />
                  </TableCell>
                  <TableCell className="text-xs">
                    {draft.fileCount} · {formatBytes(draft.sourceSize)}
                  </TableCell>
                  <TableCell>{draft.author ?? '—'}</TableCell>
                  <TableCell className="text-xs">{formatTime(draft.createdAt)}</TableCell>
                  <TableCell className="space-x-3 text-right text-sm">
                    {draft.revision > 1 && (
                      <Link
                        href={routes.diff(org.slug, app.slug, feature.slug, draft.revision)}
                        className="hover:underline"
                      >
                        Diff
                      </Link>
                    )}
                    <Link
                      href={routes.draftPreview(org.slug, app.slug, feature.slug, draft.revision)}
                      className="hover:underline"
                    >
                      Preview
                    </Link>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      <Section
        title="Builds"
        description="Builds run in the isolated build worker against an environment's active contract."
      >
        {builds.length === 0 ? (
          <EmptyState title="No builds">Open a draft to start one.</EmptyState>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Build</TableHead>
                <TableHead>State</TableHead>
                <TableHead>Draft</TableHead>
                <TableHead>Environment</TableHead>
                <TableHead>Artifact</TableHead>
                <TableHead>Queued</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {builds.map((build) => (
                <TableRow key={build.id}>
                  <TableCell>
                    <Link
                      href={routes.build(org.slug, app.slug, build.id)}
                      className="font-mono text-xs hover:underline"
                    >
                      {shortId(build.id)}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <BuildStateBadge state={build.state} />
                    {build.attempts > 1 && (
                      <span className="ml-1 text-xs text-muted-foreground">
                        attempt {build.attempts}
                      </span>
                    )}
                  </TableCell>
                  <TableCell>{build.revision === null ? '—' : `r${build.revision}`}</TableCell>
                  <TableCell>{build.environment ?? '—'}</TableCell>
                  <TableCell>
                    <Digest value={build.artifactDigest} />
                  </TableCell>
                  <TableCell className="text-xs">{formatTime(build.createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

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
                  <TableCell className="font-medium">{release.version}</TableCell>
                  <TableCell>
                    <Digest value={release.digest} />
                  </TableCell>
                  <TableCell>{release.revision === null ? '—' : `r${release.revision}`}</TableCell>
                  <TableCell>
                    <EvidenceBadges evidence={release.evidence} />
                  </TableCell>
                  <TableCell className="text-xs">
                    {release.approved ? (
                      <span>
                        <Badge variant="success">approved</Badge> {release.approvedBy ?? ''}{' '}
                        {formatTime(release.approvedAt)}
                      </span>
                    ) : (
                      <Badge variant="secondary">not approved</Badge>
                    )}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-3 text-sm">
                      <Link
                        href={routes.build(org.slug, app.slug, release.buildRunId)}
                        className="hover:underline"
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
                        className="hover:underline"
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

      {org.can.pushDrafts && (
        <Section title="Upload a new revision">
          <DraftUpload org={org.slug} app={app.slug} feature={feature.slug} />
        </Section>
      )}
    </AppLayout>
  );
}
