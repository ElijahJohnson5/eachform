import { Link, usePoll } from '@inertiajs/react';
import { cn } from 'cn';
import { CheckIcon, ChevronRightIcon, XIcon } from 'lucide-react';
import type { ReactNode } from 'react';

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
  RelativeTime,
  Section,
  StateLabel,
} from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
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

function stageTone(outcome: string | null): Tone {
  if (outcome === 'succeeded' || outcome === 'passed') return 'ok';
  if (outcome === 'failed') return 'bad';
  return 'idle';
}

export default function Show({ org, app, build, report, evidence, artifact }: Props) {
  const running = build.state === 'queued' || build.state === 'leased' || build.state === 'running';
  usePoll(5_000, {}, { autoStart: running });
  const feature = build.feature;
  const canApprove = artifact !== null && !artifact.approved && org.can.approve;
  const approvalTarget =
    artifact === null
      ? null
      : {
          buildRunId: build.id,
          digest: artifact.digest,
          version: artifact.version,
          feature: feature ?? '',
          permissions: artifact.permissions,
          collections: artifact.collections,
          hooks: artifact.hooks,
        };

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
          <span className="flex flex-wrap items-center gap-3">
            <span>
              Build <span className="font-mono tracking-[-0.03em]">{shortId(build.id)}</span>
            </span>
            <BuildStateBadge state={build.state} />
          </span>
        }
        description={
          running
            ? 'Waiting for the build worker; this page refreshes itself.'
            : 'One run of the isolated build worker: what went in, what it reported, and the artifact it produced.'
        }
        actions={
          canApprove && build.state === 'succeeded' && approvalTarget !== null ? (
            <ApprovalDialog org={org.slug} app={app.slug} target={approvalTarget} size="default" />
          ) : undefined
        }
      />

      <ol className="grid overflow-hidden rounded-lg border border-rule bg-surface text-sm md:grid-cols-4">
        <Custody step="Source" done={build.revision !== null}>
          {feature !== null && build.revision !== null ? (
            <Link
              href={routes.draft(org.slug, app.slug, feature, build.revision)}
              className="font-mono font-semibold hover:underline hover:underline-offset-4"
            >
              {feature} r{build.revision}
            </Link>
          ) : (
            '—'
          )}
        </Custody>
        <Custody
          step="Build"
          done={build.state === 'succeeded'}
          failed={!running && build.state !== 'succeeded'}
        >
          <span>
            {build.state === 'succeeded'
              ? 'Built and tested'
              : running
                ? 'In progress'
                : `Ended: ${build.state}`}
            {build.environment !== null && (
              <span className="text-graphite">
                {' '}
                for <span className="font-mono">{build.environment}</span>
              </span>
            )}
          </span>
        </Custody>
        <Custody step="Artifact" done={artifact !== null}>
          {artifact === null ? (
            <span className="text-graphite">Not produced</span>
          ) : (
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="font-mono font-bold">{artifact.version}</span>
              <Digest value={artifact.digest} copy={false} />
            </span>
          )}
        </Custody>
        <Custody step="Approval" done={artifact?.approved === true} seal>
          {artifact === null ? (
            <span className="text-graphite">—</span>
          ) : artifact.approved ? (
            <span className="text-seal-ink">
              Signed <RelativeTime value={artifact.approvedAt} />
            </span>
          ) : (
            <span className="text-graphite">Waiting for a publisher</span>
          )}
        </Custody>
      </ol>

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="grid min-w-0 gap-6">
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
                  <ol className="flex flex-wrap items-center gap-y-2 text-sm">
                    {keyed(report.stages, (stage) => stage.name).map(
                      ({ key, item: stage }, index) => (
                        <li key={key} className="flex items-center">
                          {index > 0 && (
                            <span aria-hidden className="mx-2 h-px w-5 bg-rule-strong" />
                          )}
                          <span className="flex items-center gap-2 rounded-md border border-rule px-2.5 py-1">
                            <StateLabel tone={stageTone(stage.outcome)}>{stage.name}</StateLabel>
                            {stage.durationMs !== null && (
                              <span className="font-mono text-xs text-graphite">
                                {stage.durationMs} ms
                              </span>
                            )}
                          </span>
                        </li>
                      ),
                    )}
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
                  <ul className="grid divide-y divide-rule/70 text-sm">
                    {keyed(
                      report.diagnostics,
                      (d) => `${d.file ?? ''}:${d.line ?? ''}:${d.code ?? ''}`,
                    ).map(({ key, item: diagnostic }) => (
                      <li key={key} className="flex flex-wrap items-baseline gap-2 py-2">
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
                          <code className="text-xs text-graphite">{diagnostic.code}</code>
                        )}
                        <span className="w-full whitespace-pre-wrap">{diagnostic.message}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
              <Section title={`Acceptance tests (${report.tests.length})`}>
                {report.tests.length === 0 ? (
                  <EmptyState title="No tests reported" />
                ) : (
                  <div className="grid divide-y divide-rule/70 border-y border-rule/70">
                    {keyed(report.tests, (test) => test.name).map(({ key, item: test }) => (
                      <details key={key} className="group" open={test.outcome === 'failed'}>
                        <summary className="flex cursor-pointer list-none items-center gap-3 py-2.5 text-sm [&::-webkit-details-marker]:hidden">
                          <ChevronRightIcon
                            className="size-4 shrink-0 text-graphite transition-transform group-open:rotate-90"
                            aria-hidden
                          />
                          <StateLabel tone={test.outcome === 'passed' ? 'ok' : 'bad'}>
                            {test.outcome}
                          </StateLabel>
                          <span className="min-w-0 truncate">{test.name}</span>
                        </summary>
                        <div className="grid gap-3 pb-4 pl-7 md:grid-cols-2">
                          <div className="grid gap-1">
                            <p className="text-xs font-semibold text-graphite">Expected</p>
                            <JsonView value={test.expected} />
                          </div>
                          <div className="grid gap-1">
                            <p className="text-xs font-semibold text-graphite">Actual</p>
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
                    className="text-sm font-semibold hover:underline hover:underline-offset-4"
                  >
                    Preview
                  </Link>
                  {artifact.approved ? (
                    <Badge variant="seal">approved {formatTime(artifact.approvedAt)}</Badge>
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
                          <span key="sig" className="grid gap-1">
                            <span>
                              key <code>{artifact.signature.keyId ?? '—'}</code> (
                              {artifact.signature.alg ?? '—'}), certified by{' '}
                              <code>{artifact.signature.issuer ?? '—'}</code> until{' '}
                              {formatTime(artifact.signature.certificateNotAfter)}
                            </span>
                            <span className="text-xs text-graphite">
                              envelope <Digest value={artifact.signature.envelopeDigest} />
                            </span>
                          </span>,
                        ],
                      ] as [string, ReactNode][])),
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
                      <TableCell className="font-mono text-[0.8rem]">{file.path}</TableCell>
                      <TableCell>
                        <Digest value={file.digest} copy={false} />
                      </TableCell>
                      <TableCell className="text-right font-mono text-xs">
                        {formatBytes(file.size)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <details className="group">
                <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-semibold [&::-webkit-details-marker]:hidden">
                  <ChevronRightIcon
                    className="size-4 text-graphite transition-transform group-open:rotate-90"
                    aria-hidden
                  />
                  Built manifest
                </summary>
                <JsonView value={artifact.manifest} className="mt-2" />
              </details>
            </Section>
          )}
        </div>

        <Section title="Run">
          <Facts
            className="grid-cols-[minmax(6rem,max-content)_1fr]"
            items={[
              [
                'Environment',
                <span key="e" className="font-mono">
                  {build.environment ?? '—'}
                </span>,
              ],
              ['Contract', <Digest key="c" value={build.contractDigest} />],
              ['Input', <Digest key="i" value={build.inputDigest} />],
              ['Attempts', `${build.attempts} of ${build.maxAttempts}`],
              [
                'Worker',
                <span key="w" className="font-mono text-[0.8rem] break-all">
                  {build.workerId ?? '—'}
                </span>,
              ],
              ['Queued', <TimeWithTitle key="q" value={build.createdAt} />],
              ['Started', <TimeWithTitle key="s" value={build.startedAt} />],
              ['Finished', <TimeWithTitle key="f" value={build.finishedAt} />],
              ...(build.error === null
                ? []
                : ([
                    [
                      'Error',
                      <span key="e" className="text-halted">
                        {build.error}
                      </span>,
                    ],
                  ] as [string, ReactNode][])),
            ]}
          />
        </Section>
      </div>
    </AppLayout>
  );
}

function TimeWithTitle({ value }: { value: string | null }) {
  if (value === null) return <span className="text-graphite">—</span>;
  return (
    <span title={formatTime(value)}>
      <RelativeTime value={value} />
    </span>
  );
}

/** One link in the chain from source to approval. */
function Custody({
  step,
  done,
  failed = false,
  seal = false,
  children,
}: {
  step: string;
  done: boolean;
  failed?: boolean;
  seal?: boolean;
  children: ReactNode;
}) {
  return (
    <li className="grid content-start gap-1.5 border-rule p-4 not-last:border-b md:not-last:border-r md:not-last:border-b-0">
      <span className="flex items-center gap-2 text-xs font-semibold text-graphite">
        <span
          aria-hidden
          className={cn(
            'flex size-4 items-center justify-center rounded-full border',
            done
              ? seal
                ? 'border-seal bg-seal text-white'
                : 'border-synced bg-synced text-white'
              : failed
                ? 'border-halted bg-halted text-white'
                : 'border-rule-strong',
          )}
        >
          {done && <CheckIcon className="size-3" strokeWidth={3} />}
          {failed && !done && <XIcon className="size-3" strokeWidth={3} />}
        </span>
        {step}
      </span>
      <span className="min-w-0">{children}</span>
    </li>
  );
}
