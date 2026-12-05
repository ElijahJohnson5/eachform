import { useForm } from '@inertiajs/react';
import { CheckIcon, CircleAlertIcon, InfoIcon, ShieldCheckIcon, XIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { RelativeTime } from '@/components/common.tsx';
import { ReasonDialog } from '@/components/reason-dialog.tsx';
import { StudioStatePill } from '@/components/status.tsx';
import { Button } from '@/components/ui/button';
import { routes } from '@/lib/routes.ts';
import { featureName, list, staleMembers, staleReasons, tenantName } from '@/lib/vocabulary.ts';
import type { OrgContext } from '@/types/index.ts';
import type { ReviewDetail } from '@/types/review.ts';

function Check({ ok, children }: { ok: boolean | null; children: ReactNode }) {
  const Icon = ok === null ? InfoIcon : ok ? CheckIcon : XIcon;
  return (
    <li className="grid grid-cols-[1rem_minmax(0,1fr)] items-start gap-2.5 text-sm">
      <Icon
        aria-hidden
        className={
          ok === null
            ? 'mt-0.5 size-4 text-graphite'
            : ok
              ? 'mt-0.5 size-4 text-synced'
              : 'mt-0.5 size-4 text-halted'
        }
      />
      <span className="text-pretty">{children}</span>
    </li>
  );
}

/** Why the signed-in member cannot approve or refuse, or `null` when they can. */
export function blockedBy(org: OrgContext): { approve: string | null; refuse: string | null } {
  const approver =
    'Approving needs the publisher or owner role. Ask an owner of this organization to change yours.';
  return {
    approve: org.can.approve && org.can.install ? null : approver,
    refuse: org.can.approve ? null : 'Refusing needs the publisher or owner role.',
  };
}

/**
 * The decision for a waiting request: what approving does, the checks it passes, and Approve or
 * Refuse. Approve submits the digests this page displayed, so the approval binds to exactly
 * what the publisher saw; the server checks them again.
 */
export function DecisionPanel({
  org,
  app,
  detail,
}: {
  org: OrgContext;
  app: string;
  detail: ReviewDetail;
}) {
  const { request, status, freshness, hooks } = detail;
  const tenant = tenantName(request.tenant);
  const feature = featureName(request.feature);
  const form = useForm({
    artifact_digest: detail.decision.artifactDigest,
    binding_digest: detail.decision.bindingDigest,
    evidence: detail.decision.evidence,
  });
  const blocked = blockedBy(org);
  const stale = freshness !== null && !freshness.current;
  const evidence = status.evidence;
  const evidenceOk =
    evidence === undefined || evidence === null
      ? null
      : ['passed', 'approved'].includes(evidence.state);
  const approveBlocked =
    blocked.approve ?? (stale ? 'This request is out of date, so it can’t be approved.' : null);

  if (request.state !== 'awaiting_approval') {
    return <Outcome detail={detail} />;
  }

  return (
    <section
      aria-labelledby="decision-title"
      className="overflow-hidden rounded-lg border border-rule bg-surface shadow-[0_1px_0_var(--rule)]"
    >
      <div aria-hidden className="h-1 bg-seal" />
      <div className="grid gap-4 p-5">
        <div className="grid gap-1">
          <h2 id="decision-title" className="flex items-center gap-2 text-[1.02rem] font-bold">
            <ShieldCheckIcon aria-hidden className="size-4.5 text-seal" />
            Your decision
          </h2>
          <p className="text-sm text-pretty text-graphite">
            {request.kind === 'rollback'
              ? `Approving restores ${request.version} to ${tenant} in ${request.environment}, exactly as it ran before.`
              : `Approving publishes exactly the revision on this page to ${tenant} in ${request.environment}.`}{' '}
            Your runtimes pick it up with the next generation.
          </p>
        </div>

        <ul className="grid gap-2" aria-label="Checks">
          <Check ok={!stale}>
            {stale
              ? `Changed since ${tenant} asked: ${list(staleReasons(freshness?.changed ?? []))}.`
              : `Still exactly what ${tenant} asked for.`}
          </Check>
          {hooks.length > 0 && (
            <Check ok={evidenceOk}>
              {evidenceOk === true
                ? `Your tests passed for the ${list(hooks)} ${hooks.length === 1 ? 'guard' : 'guards'}.`
                : (evidence?.reason ?? 'Your tests have not passed for its guards yet.')}
            </Check>
          )}
          {hooks.length > 0 && (
            <Check ok={null}>
              It goes live once your app switches the {list(hooks)}{' '}
              {hooks.length === 1 ? 'guard' : 'guards'} on (your guard rollout).
            </Check>
          )}
        </ul>

        <div className="grid gap-2">
          <Button
            variant="seal"
            size="lg"
            className="w-full"
            disabled={approveBlocked !== null || form.processing}
            aria-describedby={approveBlocked === null ? undefined : 'approve-blocked'}
            onClick={() =>
              form.post(routes.reviewApproval(org.slug, app, request.environment, request.id), {
                preserveScroll: true,
              })
            }
          >
            <CheckIcon aria-hidden />
            {form.processing
              ? 'Approving…'
              : request.kind === 'rollback'
                ? 'Approve and restore'
                : 'Approve and publish'}
          </Button>
          <ReasonDialog
            trigger={
              <Button
                variant="outline"
                className="w-full"
                disabled={blocked.refuse !== null}
                aria-describedby={blocked.refuse === null ? undefined : 'approve-blocked'}
              >
                Refuse…
              </Button>
            }
            title={`Refuse ${feature} ${request.version} for ${tenant}?`}
            description={`${tenant} keeps what it runs today and sees your reason in Studio.`}
            action={routes.reviewRefusal(org.slug, app, request.environment, request.id)}
            submitLabel="Refuse request"
            reasonLabel="Reason (the tenant sees this)"
            destructive
          />
          {approveBlocked !== null && (
            <p id="approve-blocked" className="flex gap-2 text-sm text-graphite">
              <CircleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>{approveBlocked}</span>
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

/** What became of a decided request. */
function Outcome({ detail }: { detail: ReviewDetail }) {
  const { request, status, decidedBy } = detail;
  const tenant = tenantName(request.tenant);
  const sentence: Record<string, string> = {
    awaiting_approval: '',
    deploying: `Approved. It reaches ${tenant} once your runtimes confirm the new generation.`,
    active: `Live for ${tenant}.`,
    blocked: `Approved, but blocked: ${status.reason ?? 'the guard rollout stopped.'}`,
    replaced: `${tenant} has since moved to another revision.`,
    refused: `Refused. ${tenant} keeps what it ran before.`,
    stale: `Out of date: ${list(staleReasons(staleMembers(request.reason))) || 'something it was bound to changed'}. ${tenant} has to ask again in Studio.`,
    failed: status.reason ?? 'The runtime could not activate it.',
  };
  return (
    <section
      aria-labelledby="outcome-title"
      className="grid gap-3 rounded-lg border border-rule bg-surface p-5"
    >
      <h2 id="outcome-title" className="text-[1.02rem] font-bold">
        Outcome
      </h2>
      <StudioStatePill state={status.state} />
      <p className="text-sm text-pretty">{sentence[status.state]}</p>
      {status.state === 'deploying' && status.reason !== null && (
        <p className="text-sm text-graphite">{status.reason}</p>
      )}
      {request.state === 'refused' && request.reason !== null && (
        <blockquote className="border-l-2 border-rule-strong pl-3 text-sm text-graphite">
          “{request.reason}”
        </blockquote>
      )}
      {request.decidedAt !== null && (
        <p className="text-xs text-graphite">
          {request.state === 'stale'
            ? 'Went out of date'
            : request.decidedBy === 'policy'
              ? 'Decided by your publish policy'
              : decidedBy === null
                ? 'Decided'
                : `Decided by ${decidedBy}`}{' '}
          <RelativeTime value={request.decidedAt} />
        </p>
      )}
    </section>
  );
}
