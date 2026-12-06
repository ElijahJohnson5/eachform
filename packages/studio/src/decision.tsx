'use client';

// The provider's publish policy (ADR-0027) as Studio says it: before publishing, what the policy
// would decide (a prediction the preview carries); after a refusal, why and what to do instead.
// Reasons and alternatives are the control plane's plain language, rendered as text.

import type { ReactNode } from 'react';

import { isRecord, StudioRequestError } from './request.ts';
import { decisionAlternatives, decisionReasons } from './status.ts';
import type { DecisionReason, PublicationDecision } from './types.ts';
import { TechnicalDetails } from './ui.tsx';

/**
 * The rules that decided, for provider staff only (the host's `showTechnicalDetails`): a tenant
 * reads what the change does and what happens to it, never a rule's id.
 */
function DecidingRules({ decision }: { readonly decision: PublicationDecision }): ReactNode {
  const rules = [
    ...(decision.rules ?? []),
    ...(decision.reasons ?? []).flatMap((reason) => (reason.rule ? [reason.rule] : [])),
  ];
  const codes = (decision.reasons ?? []).flatMap((reason) => (reason.code ? [reason.code] : []));
  return (
    <TechnicalDetails
      rows={[
        { label: 'Matched rules', value: rules.length > 0 ? [...new Set(rules)].join(', ') : null },
        { label: 'Reason codes', value: codes.length > 0 ? [...new Set(codes)].join(', ') : null },
      ]}
    />
  );
}

function readReasons(value: unknown): readonly DecisionReason[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown): DecisionReason[] => {
    if (typeof item === 'string') return [{ message: item }];
    if (!isRecord(item) || typeof item['message'] !== 'string') return [];
    const alternative = item['alternative'];
    return [
      {
        message: item['message'],
        ...(typeof alternative === 'string' ? { alternative } : {}),
      },
    ];
  });
}

function readStrings(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item: unknown): item is string => typeof item === 'string')
    : [];
}

/** The policy's denial from a refused publish request (409 `policy_denied`), or `null`. */
export function policyDenial(error: unknown): PublicationDecision | null {
  if (!(error instanceof StudioRequestError) || error.code !== 'policy_denied') return null;
  const details = isRecord(error.details) ? error.details : {};
  return {
    outcome: 'deny',
    reasons: readReasons(details['reasons']),
    alternatives: readStrings(details['alternatives']),
  };
}

/** A denied change: one sentence, the reasons, and what the organization can do instead. */
export function PolicyDenied({
  decision,
  provider,
}: {
  readonly decision: PublicationDecision;
  readonly provider: string;
}): ReactNode {
  const reasons = decisionReasons(decision);
  const alternatives = decisionAlternatives(decision);
  return (
    <div
      className="ef-notice ef-notice--danger ef-notice--stack"
      role="alert"
      data-testid="policy-denied"
    >
      <p className="ef-notice__title">{provider}’s rules don’t allow publishing this change.</p>
      {reasons ? <p>{reasons}</p> : null}
      <p>{alternatives ?? 'Change the draft, then publish again.'}</p>
      <DecidingRules decision={decision} />
    </div>
  );
}

/**
 * What happens when the person publishes, from the policy's prediction: live right away, a
 * review first (and why), or not allowed. Without a prediction, the general rule.
 */
export function PolicyOutlook({
  decision,
  provider,
}: {
  readonly decision: PublicationDecision | null | undefined;
  readonly provider: string;
}): ReactNode {
  if (decision?.outcome === 'deny') return <PolicyDenied decision={decision} provider={provider} />;
  if (decision?.outcome === 'review') {
    const reasons = decisionReasons(decision);
    // A supported way to publish without the review, when the policy names one.
    const alternatives = decisionAlternatives(decision);
    return (
      <div className="ef-publish__outlook" data-testid="policy-outlook" data-outcome="review">
        <p>{provider} reviews this change before it goes live.</p>
        {reasons ? <p className="ef-publish__why">{reasons}</p> : null}
        {alternatives ? <p className="ef-publish__why">{alternatives}</p> : null}
        <DecidingRules decision={decision} />
      </div>
    );
  }
  if (decision?.outcome === 'permit') {
    return (
      <p className="ef-publish__outlook" data-testid="policy-outlook" data-outcome="permit">
        {provider}’s rules let this change go live right away.
      </p>
    );
  }
  return (
    <p className="ef-publish__outlook" data-testid="policy-outlook">
      {provider}’s rules decide whether it goes live right away or waits for their review.
    </p>
  );
}
