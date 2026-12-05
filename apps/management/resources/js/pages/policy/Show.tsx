import { router, usePage } from '@inertiajs/react';
import { useMemo, useState } from 'react';

import { Digest, Facts, PageHeader, RelativeTime, Section } from '@/components/common.tsx';
import { ActionSwitches } from '@/components/policy/action-switches.tsx';
import {
  LimitsFields,
  PreviewDataFields,
  TenantScopeFields,
} from '@/components/policy/policy-settings.tsx';
import { PresetPicker } from '@/components/policy/preset-picker.tsx';
import { ReadinessNotice } from '@/components/policy/readiness.tsx';
import { RevisionHistory } from '@/components/policy/revision-history.tsx';
import { RuleTable } from '@/components/policy/rule-table.tsx';
import { SaveReview } from '@/components/policy/save-review.tsx';
import { TechnicalDetails } from '@/components/status.tsx';
import { Button } from '@/components/ui/button';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { plural } from '@/lib/format.ts';
import { policyDifferences } from '@/lib/policy-diff.ts';
import {
  moveRule,
  permitsAnything,
  policySentence,
  presetTitle,
  setActionAllowed,
  setRuleOutcome,
  withPresetLabel,
} from '@/lib/policy.ts';
import type { PublishPolicy } from '@/lib/policy.ts';
import { routes } from '@/lib/routes.ts';
import { tenantName as nameOf } from '@/lib/vocabulary.ts';
import type { AppRef, EnvironmentRef, OrgContext } from '@/types/index.ts';
import type { PolicyPageData, SimulationView } from '@/types/policy.ts';
import { isSimulation } from '@/types/policy.ts';

interface Props {
  org: OrgContext;
  app: AppRef;
  environment: EnvironmentRef;
  page: PolicyPageData;
}

function complete(policy: PublishPolicy): PublishPolicy {
  return policy.preview === undefined ? { ...policy, preview: { data: 'live-read-only' } } : policy;
}

export default function Show({ org, app, environment, page }: Props) {
  const latest = page.revisions[0];
  return (
    <AppLayout
      org={org}
      app={app}
      environment={environment}
      title={`Publish policy, ${environment.name}`}
      crumbs={[{ label: 'Publish policy' }]}
    >
      <PageHeader
        title="Publish policy"
        description={
          <>
            Decide which changes your tenants publish from Studio go live in {environment.name}{' '}
            without you, and which wait for your review.
            {!org.can.approve &&
              ' You can read this policy; changing it needs the publisher or owner role.'}
          </>
        }
        meta={
          latest === undefined ? (
            <span className="text-graphite">Review everything (built in)</span>
          ) : (
            <span className="text-graphite">
              {presetTitle(latest.preset)}, revision {latest.revision},{' '}
              {latest.author === null ? 'set up' : `saved by ${latest.author}`}{' '}
              <RelativeTime value={latest.createdAt} />
            </span>
          )
        }
      />
      {/* Keyed by revision: a save resets the draft to what was stored. */}
      <PolicyEditor
        key={page.current.digest}
        org={org}
        app={app}
        environment={environment}
        page={page}
      />
    </AppLayout>
  );
}

function PolicyEditor({ org, app, environment, page }: Props) {
  const saved = useMemo(() => complete(page.current.policy), [page.current.policy]);
  const [draft, setDraft] = useState<PublishPolicy>(saved);
  const [reviewing, setReviewing] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [simulatedFor, setSimulatedFor] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { flash, props } = usePage<{ errors?: Record<string, string> }>();
  const editable = org.can.approve;
  const env = environment.name;

  const tenantName = (id: string) => {
    const tenant = page.tenants.find((candidate) => candidate.externalId === id);
    return tenant === undefined ? id : nameOf(tenant);
  };
  const differences = policyDifferences(saved, draft, tenantName);
  const dirty = JSON.stringify(saved) !== JSON.stringify(draft);
  const flashed = flash['simulation'];
  const simulation: SimulationView | null =
    isSimulation(flashed) && simulatedFor === JSON.stringify(draft) ? flashed : null;

  const edit = (next: PublishPolicy) => setDraft(withPresetLabel(next, page.presets));
  const review = () => {
    setReviewing(true);
    setSimulatedFor(JSON.stringify(draft));
    router.post(routes.policySimulation(org.slug, app.slug, env), draft, {
      preserveState: true,
      preserveScroll: true,
      onStart: () => setSimulating(true),
      onFinish: () => setSimulating(false),
    });
  };
  const save = () => {
    router.put(routes.policy(org.slug, app.slug, env), draft, {
      preserveScroll: true,
      onStart: () => setSaving(true),
      onFinish: () => setSaving(false),
      onSuccess: () => setReviewing(false),
    });
  };

  return (
    <>
      <ReadinessNotice
        readiness={page.readiness}
        app={app.slug}
        environment={env}
        permits={permitsAnything(draft)}
      />

      <section
        aria-labelledby="policy-summary"
        className="grid gap-1.5 border-l-3 border-ink py-1 pl-5"
      >
        <h2 id="policy-summary" className="text-sm font-semibold text-graphite">
          {dirty ? 'With your unsaved changes' : 'In short'}
        </h2>
        <p
          className="max-w-[68ch] text-[1.12rem] leading-relaxed font-medium text-pretty"
          data-testid="policy-sentence"
        >
          {policySentence(draft, env, tenantName)}
        </p>
      </section>

      <Section
        title="Start from a preset"
        description="A preset fills in the rules below. You can still change any of them."
      >
        <PresetPicker draft={draft} presets={page.presets} editable={editable} onPick={edit} />
      </Section>

      <Section
        title="Rules"
        description="Eachform splits each change into parts (a new page, a renamed field, an action it uses). For each part, the first rule that matches decides. A change goes live on its own only when every part may; otherwise the strictest outcome wins."
      >
        <RuleTable
          policy={draft}
          editable={editable}
          onOutcome={(id, outcome) => edit(setRuleOutcome(draft, id, outcome))}
          onMove={(id, by) => edit(moveRule(draft, id, by))}
          onDefault={(outcome) => edit({ ...draft, default: outcome })}
        />
      </Section>

      <Section
        title="Actions"
        description="What tenants’ pages can do in your app, from your capability catalog. Each one needs your review until you switch it on; actions you add to your app later start switched off."
      >
        <ActionSwitches
          actions={page.actions}
          draft={draft}
          editable={editable}
          onToggle={(action, allowed) => edit(setActionAllowed(draft, action, allowed))}
        />
      </Section>

      <div className="grid items-start gap-6 xl:grid-cols-2">
        <Section
          title="Limits"
          description="Going past the page or record limits is refused; past the hourly limit, changes wait for you."
        >
          <LimitsFields
            draft={draft}
            editable={editable}
            onChange={(limits) => edit({ ...draft, limits })}
          />
        </Section>
        <Section
          title="Who it applies to"
          description="Changes from tenants left out always wait for your review."
        >
          <TenantScopeFields
            draft={draft}
            tenants={page.tenants}
            editable={editable}
            onChange={(tenants) => edit({ ...draft, tenants })}
          />
        </Section>
      </div>

      <Section
        title="Preview data"
        description="What tenant admins see in Studio’s preview before they publish."
      >
        <PreviewDataFields
          draft={draft}
          editable={editable}
          onChange={(data) => edit({ ...draft, preview: { data } })}
        />
      </Section>

      <Section title="Revision history" description="Every save is kept, with who made it.">
        <RevisionHistory revisions={page.revisions} tenantName={tenantName} />
      </Section>

      <TechnicalDetails>
        <Facts
          items={[
            ['Policy digest', <Digest key="digest" value={page.current.digest} full />],
            [
              'Acts as',
              <code key="actor" className="text-xs break-all">
                {page.current.systemActor}
              </code>,
            ],
            ['Active contract', <Digest key="contract" value={page.readiness.contract} />],
            ['Catalog', <Digest key="catalog" value={page.readiness.catalog?.digest} />],
            ['Automatic decisions so far', page.decisions],
          ]}
        />
      </TechnicalDetails>

      {editable && dirty && (
        <div className="sticky bottom-4 z-20 mt-2">
          <section
            aria-label="Unsaved changes"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-ink px-4 py-3 text-surface shadow-[0_12px_32px_-12px_rgb(11_14_25/0.5)]"
          >
            <p className="text-sm">
              <span className="font-semibold">{plural(differences.length, 'unsaved change')}</span>
              <span className="text-surface/70"> to the policy for {env}</span>
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="ghost"
                className="text-surface hover:bg-surface/10"
                onClick={() => setDraft(saved)}
              >
                Discard
              </Button>
              <Button type="button" variant="seal" onClick={review}>
                Review and save
              </Button>
            </div>
          </section>
        </div>
      )}

      <SaveReview
        open={reviewing}
        onOpenChange={setReviewing}
        differences={differences}
        simulation={simulation}
        simulating={simulating}
        error={props.errors?.['policy']}
        saving={saving}
        nextRevision={(page.revisions[0]?.revision ?? 0) + 1}
        org={org.slug}
        app={app.slug}
        environment={env}
        onSave={save}
      />
    </>
  );
}
