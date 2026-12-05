import { Link } from '@inertiajs/react';

import {
  Digest,
  Facts,
  JsonView,
  PageHeader,
  RelativeTime,
  Section,
  StateDot,
} from '@/components/common.tsx';
import { PolicyReadingView } from '@/components/decision/policy-reading.tsx';
import { OutcomePill } from '@/components/policy/outcome.tsx';
import { TechnicalDetails } from '@/components/status.tsx';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { decidedPhrase, decider, decisionTitle } from '@/lib/decisions.ts';
import { OUTCOMES } from '@/lib/policy.ts';
import { routes } from '@/lib/routes.ts';
import { featureName, tenantName } from '@/lib/vocabulary.ts';
import type { AppRef, EnvironmentRef, OrgContext } from '@/types/index.ts';
import type { DecisionDetail } from '@/types/policy.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  environment: EnvironmentRef;
  detail: DecisionDetail;
}

/**
 * One decision explained: who or what decided, why in sentences, every part of the change with
 * the rule or floor that decided it, the policy revision in force, what the tenant was told, and
 * the rest of the request's story. Digests and inputs stay under Technical details.
 */
export default function Show({ org, app, environment, detail }: Props) {
  const { reading, trail } = detail;
  const row = reading.decision;
  const tenant = tenantName(row.tenant);
  const feature = featureName(row.feature);
  const told = row.decidedBy === 'policy' && row.outcome !== 'permit' ? row.reasons : [];
  return (
    <AppLayout
      org={org}
      app={app}
      environment={environment}
      title={`${feature} for ${tenant}`}
      crumbs={[
        { label: 'Activity', href: routes.activity(org.slug, app.slug) },
        { label: 'Decision' },
      ]}
    >
      <PageHeader
        title={decisionTitle(row, tenant, feature)}
        meta={
          <>
            <OutcomePill outcome={row.outcome} />
            <span className="text-graphite">
              {environment.name}, <RelativeTime value={row.at} />
            </span>
            {row.request !== null && (
              <Link
                href={routes.review(org.slug, app.slug, row.environment, row.request)}
                className="font-semibold underline decoration-rule-strong underline-offset-4"
              >
                Open the request
              </Link>
            )}
          </>
        }
      />

      <section
        aria-labelledby="how-decided"
        className="overflow-hidden rounded-lg border border-rule bg-surface"
      >
        <div aria-hidden className="h-1 bg-seal" />
        <div className="grid gap-4 p-5">
          <h2 id="how-decided" className="text-[1.02rem] font-bold">
            How it was decided
          </h2>
          <PolicyReadingView
            reading={reading}
            org={org.slug}
            app={app.slug}
            environment={row.environment}
          />
        </div>
      </section>

      {(told.length > 0 || row.refusal !== null) && (
        <Section title="What the tenant was told" description="In Studio, in these words.">
          {row.refusal !== null && (
            <blockquote className="border-l-2 border-rule-strong pl-3 text-[0.95rem] text-pretty">
              “{row.refusal}”
            </blockquote>
          )}
          {told.length > 0 && (
            <ul className="grid gap-1.5">
              {told.map((message) => (
                <li
                  key={message}
                  className="border-l-2 border-rule-strong pl-3 text-[0.95rem] text-pretty"
                >
                  {message}
                </li>
              ))}
            </ul>
          )}
          {row.alternatives.length > 0 && (
            <div className="grid gap-1">
              <p className="text-sm font-semibold">What they were offered instead</p>
              <ul className="grid list-disc gap-1 pl-5 text-sm marker:text-rule-strong">
                {row.alternatives.map((alternative) => (
                  <li key={alternative} className="text-pretty">
                    {alternative}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Section>
      )}

      {trail.length > 1 && (
        <Section title="The whole request" description="Every decision on it, oldest first.">
          <ol className="grid">
            {trail.map((step) => (
              <li
                key={step.id}
                className="grid grid-cols-[0.5rem_minmax(0,1fr)] items-baseline gap-x-3 border-b border-rule/70 py-2.5 last:border-b-0"
              >
                <StateDot tone={OUTCOMES[step.outcome].tone} className="translate-y-[-1px]" />
                <p className="text-sm text-pretty">
                  {step.id === row.id ? (
                    <strong className="font-semibold">
                      {decider(step)} {decidedPhrase(step)}
                    </strong>
                  ) : (
                    <Link
                      href={routes.decision(org.slug, app.slug, step.environment, step.id)}
                      className="underline decoration-rule-strong underline-offset-4 hover:decoration-ink"
                    >
                      {decider(step)} {decidedPhrase(step)}
                    </Link>
                  )}{' '}
                  <span className="text-graphite">
                    <RelativeTime value={step.at} />
                    {step.id === row.id && ' (this page)'}
                  </span>
                </p>
              </li>
            ))}
          </ol>
        </Section>
      )}

      <TechnicalDetails>
        <Facts
          items={[
            [
              'Decision',
              <code key="id" className="text-xs">
                {row.id}
              </code>,
            ],
            ['Artifact', <Digest key="artifact" value={detail.artifactDigest} full />],
            ['Binding', <Digest key="binding" value={detail.bindingDigest} />],
            ['Change facts', <Digest key="facts" value={detail.changeFactsDigest} />],
            ['Policy', <Digest key="policy" value={reading.policy.digest} />],
            ['Matched rules', row.rules.length === 0 ? '—' : row.rules.join(', ')],
          ]}
        />
        {detail.inputs !== null && (
          <>
            <p className="text-sm text-graphite">What the control plane measured for the policy:</p>
            <JsonView value={detail.inputs} />
          </>
        )}
        {detail.evidence !== null && (
          <>
            <p className="text-sm text-graphite">Evidence recorded with the decision:</p>
            <JsonView value={detail.evidence} />
          </>
        )}
      </TechnicalDetails>
    </AppLayout>
  );
}
