import { Link, usePoll } from '@inertiajs/react';

import { ApprovalDialog } from '@/components/approval-dialog.tsx';
import {
  BuildStateBadge,
  Digest,
  EmptyState,
  EvidenceBadges,
  Facts,
  JsonView,
  keyed,
  PageHeader,
  Section,
} from '@/components/common.tsx';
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
import type { AppRef, BuildState, Evidence, OrgContext } from '@/types/index.ts';

interface Report {
  outcome: string | null;
  reproducible: boolean | null;
  stages: { name: string | null; outcome: string | null; durationMs: number | null }[];
  diagnostics: {
    severity: string | null;
    file: string | null;
    line: number | null;
    code: string | null;
    message: string | null;
  }[];
  tests: { name: string | null; outcome: string | null; expected: unknown; actual: unknown }[];
}

interface ArtifactFile {
  id: number;
  path: string;
  digest: string;
  size: number;
}

interface Props {
  org: OrgContext;
  app: AppRef;
  build: {
    id: string;
    state: BuildState;
    attempts: number;
    maxAttempts: number;
    error: string | null;
    feature: string | null;
    revision: number | null;
    environment: string | null;
    contractDigest: string | null;
    inputDigest: string | null;
    workerId: string | null;
    leaseExpiresAt: string | null;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
  };
  report: Report | null;
  evidence: Evidence;
  artifact: {
    digest: string;
    version: string;
    sourceDigest: string;
    contractDigest: string;
    permissions: string[];
    collections: string[];
    hooks: string[];
    approved: boolean;
    approvedAt: string | null;
    signature: {
      envelopeDigest: string;
      keyId: string | null;
      alg: string | null;
      issuer: string | null;
      certificateNotAfter: string | null;
    } | null;
    manifest: unknown;
    files: ArtifactFile[];
  } | null;
}

function severityVariant(
  severity: string | null,
): 'destructive' | 'warning' | 'info' | 'secondary' {
  if (severity === 'error') return 'destructive';
  if (severity === 'warning') return 'warning';
  if (severity === 'info') return 'info';
  return 'secondary';
}

export default function Show({ org, app, build, report, evidence, artifact }: Props) {
  const running = build.state === 'queued' || build.state === 'leased' || build.state === 'running';
  usePoll(5_000, {}, { autoStart: running });
  const feature = build.feature;

  return (
    <AppLayout
      org={org}
      app={app}
      title={`Build ${shortId(build.id)}`}
      crumbs={[
        ...(feature === null
          ? []
          : [{ label: feature, href: routes.feature(org.slug, app.slug, feature) }]),
        { label: `Build ${shortId(build.id)}` },
      ]}
    >
      <PageHeader
        title={
          <>
            Build <span className="font-mono">{shortId(build.id)}</span>{' '}
            <BuildStateBadge state={build.state} />
          </>
        }
        description={
          running ? 'Waiting for the build worker; this page refreshes itself.' : undefined
        }
      />
      <Section title="Run">
        <Facts
          items={[
            [
              'Draft',
              feature !== null && build.revision !== null ? (
                <Link
                  href={routes.draft(org.slug, app.slug, feature, build.revision)}
                  className="underline"
                >
                  {feature} r{build.revision}
                </Link>
              ) : (
                '—'
              ),
            ],
            ['Environment', build.environment ?? '—'],
            ['Contract', <Digest key="c" value={build.contractDigest} />],
            ['Input digest', <Digest key="i" value={build.inputDigest} />],
            ['Attempts', `${build.attempts} of ${build.maxAttempts}`],
            ['Worker', build.workerId ?? '—'],
            ['Queued', formatTime(build.createdAt)],
            ['Started', formatTime(build.startedAt)],
            ['Finished', formatTime(build.finishedAt)],
            ...(build.error === null
              ? []
              : ([
                  [
                    'Error',
                    <span key="e" className="text-destructive">
                      {build.error}
                    </span>,
                  ],
                ] as [string, React.ReactNode][])),
          ]}
        />
      </Section>

      {report === null ? (
        <Section title="Report">
          <EmptyState title="No report yet">
            The build worker uploads it when the build completes.
          </EmptyState>
        </Section>
      ) : (
        <>
          <Section title="Stages" actions={<EvidenceBadges evidence={evidence} />}>
            {report.stages.length === 0 ? (
              <EmptyState title="No stages reported" />
            ) : (
              <ol className="flex flex-wrap gap-2">
                {keyed(report.stages, (stage) => stage.name).map(({ key, item: stage }) => (
                  <li
                    key={key}
                    className="flex items-center gap-2 rounded-md px-2 py-1 ring-1 ring-foreground/10"
                  >
                    <span className="font-medium">{stage.name}</span>
                    <Badge
                      variant={
                        stage.outcome === 'succeeded' || stage.outcome === 'passed'
                          ? 'success'
                          : stage.outcome === 'failed'
                            ? 'destructive'
                            : 'secondary'
                      }
                    >
                      {stage.outcome}
                    </Badge>
                    {stage.durationMs !== null && (
                      <span className="text-xs text-muted-foreground">{stage.durationMs} ms</span>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </Section>
          <Section
            title={`Diagnostics (${report.diagnostics.length})`}
            description="Sanitized by the build worker; shown as text."
          >
            {report.diagnostics.length === 0 ? (
              <EmptyState title="No diagnostics" />
            ) : (
              <ul className="grid gap-1.5 text-sm">
                {keyed(
                  report.diagnostics,
                  (d) => `${d.file ?? ''}:${d.line ?? ''}:${d.code ?? ''}`,
                ).map(({ key, item: diagnostic }) => (
                  <li key={key} className="flex flex-wrap items-baseline gap-2">
                    <Badge variant={severityVariant(diagnostic.severity)}>
                      {diagnostic.severity}
                    </Badge>
                    {diagnostic.file !== null && (
                      <span className="font-mono text-xs">
                        {diagnostic.file}
                        {diagnostic.line !== null && `:${diagnostic.line}`}
                      </span>
                    )}
                    {diagnostic.code !== null && (
                      <code className="text-xs text-muted-foreground">{diagnostic.code}</code>
                    )}
                    <span className="whitespace-pre-wrap">{diagnostic.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title={`Acceptance tests (${report.tests.length})`}>
            {report.tests.length === 0 ? (
              <EmptyState title="No tests reported" />
            ) : (
              <div className="grid gap-2">
                {keyed(report.tests, (test) => test.name).map(({ key, item: test }) => (
                  <details
                    key={key}
                    className="rounded-md p-2 ring-1 ring-foreground/10"
                    open={test.outcome === 'failed'}
                  >
                    <summary className="flex cursor-pointer items-center gap-2 text-sm">
                      <Badge variant={test.outcome === 'passed' ? 'success' : 'destructive'}>
                        {test.outcome}
                      </Badge>
                      {test.name}
                    </summary>
                    <div className="mt-2 grid gap-2 md:grid-cols-2">
                      <div>
                        <p className="text-xs text-muted-foreground">Expected</p>
                        <JsonView value={test.expected} />
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">Actual</p>
                        <JsonView value={test.actual} />
                      </div>
                    </div>
                  </details>
                ))}
              </div>
            )}
          </Section>
        </>
      )}

      {artifact !== null && (
        <Section
          title={`Artifact ${artifact.version}`}
          actions={
            <>
              <Link
                href={routes.artifactPreview(
                  org.slug,
                  app.slug,
                  artifact.digest,
                  build.environment ?? undefined,
                )}
                className="text-sm underline"
              >
                Preview
              </Link>
              {artifact.approved ? (
                <Badge variant="success">approved {formatTime(artifact.approvedAt)}</Badge>
              ) : org.can.approve && build.state === 'succeeded' ? (
                <ApprovalDialog
                  org={org.slug}
                  app={app.slug}
                  target={{
                    buildRunId: build.id,
                    digest: artifact.digest,
                    version: artifact.version,
                    feature: feature ?? '',
                    permissions: artifact.permissions,
                    collections: artifact.collections,
                    hooks: artifact.hooks,
                  }}
                />
              ) : (
                <Badge variant="secondary">not approved</Badge>
              )}
            </>
          }
        >
          <Facts
            items={[
              ['Digest', <Digest key="d" value={artifact.digest} full />],
              ['Source', <Digest key="s" value={artifact.sourceDigest} />],
              ['Built against', <Digest key="c" value={artifact.contractDigest} />],
              [
                'Reproducible',
                evidence.reproducible === null
                  ? 'not checked'
                  : evidence.reproducible
                    ? 'yes'
                    : 'no',
              ],
              ...(artifact.signature === null
                ? []
                : ([
                    [
                      'Approval signature',
                      <span key="sig" className="grid gap-0.5">
                        <span>
                          key <code>{artifact.signature.keyId ?? '—'}</code> (
                          {artifact.signature.alg ?? '—'}), certified by{' '}
                          <code>{artifact.signature.issuer ?? '—'}</code> until{' '}
                          {formatTime(artifact.signature.certificateNotAfter)}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          envelope <Digest value={artifact.signature.envelopeDigest} />
                        </span>
                      </span>,
                    ],
                  ] as [string, React.ReactNode][])),
            ]}
          />
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>File</TableHead>
                <TableHead>Digest</TableHead>
                <TableHead className="text-right">Size</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {artifact.files.map((file) => (
                <TableRow key={file.id}>
                  <TableCell className="font-mono text-xs">{file.path}</TableCell>
                  <TableCell>
                    <Digest value={file.digest} />
                  </TableCell>
                  <TableCell className="text-right text-xs">{formatBytes(file.size)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <details>
            <summary className="cursor-pointer text-sm">Built manifest</summary>
            <JsonView value={artifact.manifest} className="mt-2" />
          </details>
        </Section>
      )}
    </AppLayout>
  );
}
