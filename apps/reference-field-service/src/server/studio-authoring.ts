import 'server-only';
import { adapterFromEnv } from '@eachform/authoring';
import type { StudioAuthoring } from '@eachform/server/studio';

import customerIssueTracking from '../../eachform/plans/customer-issue-tracking.plan.json';
import equipmentManagement from '../../eachform/plans/equipment-management.plan.json';
import equipmentManagement110 from '../../eachform/plans/revisions/equipment-management-1.1.0.plan.json';
import equipmentManagement200 from '../../eachform/plans/revisions/equipment-management-2.0.0.plan.json';
import scheduledJobs from '../../eachform/plans/scheduled-jobs.plan.json';
import customerIssueFixtures from '../../eachform/previews/customer-issue-tracking.preview.json';
import equipmentFixtures from '../../eachform/previews/equipment-management.preview.json';
import { eachform } from './eachform.ts';
import { withNewFeatures } from './studio-new-features.ts';

// Studio conversational drafts (ADR-0023). Off unless EACHFORM_AUTHORING_MODEL names an adapter:
// `scripted` (EACHFORM_AUTHORING_SCRIPT), `anthropic` (ANTHROPIC_API_KEY) or `openai`
// (OPENAI_API_KEY). The engine sees FieldOps' catalog, the provider plans of its installed
// revisions and synthetic preview fixtures only; it never sees records, sessions or tokens.

/** The provider plans Studio may refine: one per revision a tenant may have installed. */
const PLANS = [
  equipmentManagement,
  equipmentManagement110,
  equipmentManagement200,
  customerIssueTracking,
  scheduledJobs,
];
const FIXTURES = [equipmentFixtures, customerIssueFixtures];

/**
 * The features Studio can draft changes to on this server (none unless an adapter is configured;
 * the control plane still refuses a feature the tenant has not installed).
 */
export function studioAuthoringFeatures(): readonly string[] {
  if (!process.env['EACHFORM_AUTHORING_MODEL']) return [];
  return [
    ...new Set(
      PLANS.filter((plan) => Object.keys(plan.pages).length > 0).map((plan) => plan.feature.id),
    ),
  ];
}

export function studioAuthoring(): StudioAuthoring | undefined {
  try {
    const adapter = adapterFromEnv(process.env);
    if (!adapter) return undefined;
    // New features from blank, and plans and fixtures the control plane supplies (ADR-0030): a
    // tentative wrapper until the engine does both itself.
    return withNewFeatures({
      catalog: eachform.exportCatalog().catalog,
      contract: eachform.exportContract().bundle,
      plans: PLANS,
      fixtures: FIXTURES,
      adapter,
    });
  } catch (error) {
    // A misconfiguration turns authoring off (fail closed); the message names variables, never values.
    console.error(`Studio authoring is off: ${error instanceof Error ? error.message : 'error'}`);
    return undefined;
  }
}
