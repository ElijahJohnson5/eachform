import type { PreviewPageSpec } from '@eachform/react/preview';
import { Link, usePage, usePoll } from '@inertiajs/react';
import { useMemo } from 'react';

import {
  Digest,
  EmptyState,
  Facts,
  JsonView,
  PageHeader,
  RelativeTime,
  Section,
} from '@/components/common.tsx';
import { PagePreview, isPreviewFixtures } from '@/components/preview/page-preview.tsx';
import { ChangeList } from '@/components/review/change-list.tsx';
import { DecisionPanel } from '@/components/review/decision-panel.tsx';
import { WhoItAffects } from '@/components/review/who-it-affects.tsx';
import { StudioStatePill, TechnicalDetails } from '@/components/status.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { routes } from '@/lib/routes.ts';
import { capitalize, featureName, list, staleReasons, tenantName } from '@/lib/vocabulary.ts';
import type { AppRef, EnvironmentRef, OrgContext } from '@/types/index.ts';
import type { DecisionProblem, ReviewDetail } from '@/types/review.ts';
import { isDecisionProblem } from '@/types/review.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  environment: EnvironmentRef;
  detail: ReviewDetail;
}

export default function Show({ org, app, environment, detail }: Props) {
  const { request, status, review } = detail;
  const tenant = tenantName(request.tenant);
  const feature = featureName(request.feature);
  const waiting = request.state === 'awaiting_approval';
  const flashed = usePage().flash['decision'];
  const problem = isDecisionProblem(flashed) ? flashed : null;
  // A deploying request turns live once a runtime acknowledges: keep the page current meanwhile.
  usePoll(5000, {}, { autoStart: status.state === 'deploying' });

  const verb = request.kind === 'rollback' ? 'restore' : 'publish';
  const title = `${tenant} ${waiting ? `wants to ${verb}` : `asked to ${verb}`} ${feature} ${request.version}`;

  return (
    <AppLayout
      org={org}
      app={app}
      environment={environment}
      title={`${feature} for ${tenant}`}
      crumbs={[{ label: 'Reviews', href: routes.reviews(org.slug, app.slug) }, { label: tenant }]}
    >
      <PageHeader
        title={title}
        description={review.description ?? undefined}
        meta={
          <>
            <StudioStatePill state={status.state} />
            <span className="text-graphite">
              Asked <RelativeTime value={request.requestedAt} /> in {request.environment},{' '}
              {request.origin === 'studio_draft'
                ? 'from a draft they made in Studio'
                : 'from a revision you offered'}
            </span>
            {waiting && (
              <a
                href="#decision"
                className="font-semibold text-seal-ink underline underline-offset-4 lg:hidden"
              >
                Go to your decision
              </a>
            )}
          </>
        }
      />

      {problem !== null && <ProblemAlert problem={problem} tenant={tenant} />}
      {waiting && problem === null && detail.freshness?.current === false && (
        <Alert variant="warning">
          <AlertTitle>This request changed since {tenant} asked</AlertTitle>
          <AlertDescription>
            {capitalize(list(staleReasons(detail.freshness.changed)))}. It can’t be approved as it
            is; {tenant} needs to review it again in Studio. You can still refuse it.
          </AlertDescription>
        </Alert>
      )}

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="grid min-w-0 gap-6">
          <Section
            title={`What changes for ${tenant}`}
            description={
              detail.base === null
                ? `${tenant} doesn’t have ${feature} yet: this is the first time they get it.`
                : `Compared with ${detail.base.version}, which ${tenant} ran when they asked.`
            }
          >
            {request.summary === null ? (
              <EmptyState title="The change list isn’t available">
                Open the preview below to see the revision.
              </EmptyState>
            ) : (
              <ChangeList summary={request.summary} />
            )}
          </Section>

          <WhoItAffects review={review} />

          <PreviewSection detail={detail} org={org.slug} app={app.slug} />

          <TechnicalDetails>
            <Facts
              items={[
                [
                  'Request',
                  <code key="id" className="text-xs">
                    {request.id}
                  </code>,
                ],
                ['Artifact', <Digest key="artifact" value={detail.decision.artifactDigest} full />],
                ['Binding', <Digest key="binding" value={detail.decision.bindingDigest} full />],
                ['Installed when asked', <Digest key="base" value={detail.base?.artifactDigest} />],
                ['Installed now', <Digest key="current" value={detail.current?.artifactDigest} />],
                ['Feature', <code key="feature">{request.feature}</code>],
                [
                  'Evidence',
                  detail.decision.evidence.length === 0 ? (
                    <span key="evidence" className="text-graphite">
                      none quoted
                    </span>
                  ) : (
                    <span key="evidence" className="grid gap-1">
                      {detail.decision.evidence.map((digest) => (
                        <Digest key={digest} value={digest} />
                      ))}
                    </span>
                  ),
                ],
                ['Observed generation', status.observedGeneration ?? '—'],
              ]}
            />
            <p className="text-sm text-graphite">
              The binding pins everything the approval covers: the artifact, the contract it was
              built against, the preview data, the tenant’s installed revision and the access it
              asks for.
            </p>
            <JsonView value={detail.binding} />
          </TechnicalDetails>
        </div>

        <aside id="decision" className="grid scroll-mt-16 gap-4 lg:sticky lg:top-20">
          <DecisionPanel org={org} app={app.slug} detail={detail} />
          <Link
            href={routes.feature(org.slug, app.slug, request.feature)}
            className="text-sm text-graphite underline decoration-rule-strong underline-offset-4 hover:text-ink"
          >
            {feature} for every tenant
          </Link>
        </aside>
      </div>
    </AppLayout>
  );
}

function ProblemAlert({ problem, tenant }: { problem: DecisionProblem; tenant: string }) {
  const changed = problem.details?.changed ?? [];
  if (problem.code === 'stale_approval' && changed.length > 0) {
    return (
      <Alert variant="warning">
        <AlertTitle>This request changed since you opened it</AlertTitle>
        <AlertDescription>
          {capitalize(list(staleReasons(changed)))}. Nothing was published. {tenant} needs to review
          it again in Studio; the page now shows its current state.
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert variant={problem.code === 'stale_approval' ? 'warning' : 'destructive'}>
      <AlertTitle>
        {problem.code === 'stale_approval' ? 'Already decided' : 'Not approved'}
      </AlertTitle>
      <AlertDescription>{problem.message}</AlertDescription>
    </Alert>
  );
}

function PreviewSection({ detail, org, app }: { detail: ReviewDetail; org: string; app: string }) {
  const fixtures = isPreviewFixtures(detail.fixtures) ? detail.fixtures : null;
  const pages = useMemo<PreviewPageSpec[]>(
    () =>
      detail.pages.map((page) => ({
        id: page.id,
        slug: page.slug,
        title: page.title,
        audience: page.audience,
        tree: page.tree,
      })),
    [detail.pages],
  );
  const artifactPreview = routes.artifactPreview(
    org,
    app,
    detail.decision.artifactDigest,
    detail.request.environment,
  );
  return (
    <Section
      title="Preview"
      description="The revision’s pages on the sample data you offered with it. Forms change only this copy; nothing reaches the tenant."
    >
      {pages.length > 0 && fixtures !== null ? (
        <PagePreview feature={detail.request.feature} pages={pages} fixtures={fixtures} />
      ) : pages.length > 0 ? (
        <EmptyState title="No sample data came with this revision">
          The pages can’t be shown without the offer’s preview data.
        </EmptyState>
      ) : null}
      {detail.slots.length > 0 && (
        <p className="text-sm">
          It also adds panels to {list(detail.slots.map((slot) => `“${slot}”`))}.{' '}
          <Link
            href={artifactPreview}
            className="font-semibold underline decoration-rule-strong underline-offset-4"
          >
            Preview the panels
          </Link>
        </p>
      )}
      {pages.length === 0 && detail.slots.length === 0 && (
        <EmptyState title="Nothing to preview">This revision has no pages or panels.</EmptyState>
      )}
    </Section>
  );
}
