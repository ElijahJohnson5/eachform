import 'server-only';
import { adapterFromEnv, createAuthoringEngine } from '@eachform/authoring';
import type { StudioAuthoring } from '@eachform/server/studio';

import customerIssueTracking from '../../eachform/plans/customer-issue-tracking.plan.json';
import equipmentManagement from '../../eachform/plans/equipment-management.plan.json';
import equipmentManagement110 from '../../eachform/plans/revisions/equipment-management-1.1.0.plan.json';
import equipmentManagement200 from '../../eachform/plans/revisions/equipment-management-2.0.0.plan.json';
import scheduledJobs from '../../eachform/plans/scheduled-jobs.plan.json';
import customerIssueFixtures from '../../eachform/previews/customer-issue-tracking.preview.json';
import equipmentFixtures from '../../eachform/previews/equipment-management.preview.json';
import { eachform } from './eachform.ts';

// Studio conversational drafts (ADR-0023, ADR-0029). Off unless EACHFORM_AUTHORING_MODEL names an
// adapter: `scripted` (EACHFORM_AUTHORING_SCRIPT), `anthropic` (ANTHROPIC_API_KEY) or `openai`
// (OPENAI_API_KEY). The engine sees FieldOps' catalog and contract, the provider plans of the
// revisions a tenant may have installed and their synthetic preview fixtures. The control plane
// also supplies each conversation's base plan (an offer made with its plan, or a Studio-published
// draft) and its fixtures, which take precedence over these. It never sees records, sessions or tokens. Studio drafts
// any feature the organization has installed, and new features of its own (the control plane
// refuses the rest).

/** Provider plans Studio may refine when an offer came without one: one per revision. */
const PLANS = [
  equipmentManagement,
  equipmentManagement110,
  equipmentManagement200,
  customerIssueTracking,
  scheduledJobs,
];
const FIXTURES = [equipmentFixtures, customerIssueFixtures];

export function studioAuthoring(): StudioAuthoring | undefined {
  try {
    const adapter = adapterFromEnv(process.env);
    if (!adapter) return undefined;
    const mode = process.env['EACHFORM_AUTHORING_MODE'];
    return createAuthoringEngine({
      catalog: eachform.exportCatalog().catalog,
      contract: eachform.exportContract().bundle,
      plans: PLANS,
      fixtures: FIXTURES,
      adapter,
      // What Studio tells an administrator names us ("Ask FieldOps to add this rule").
      provider: 'FieldOps',
      ...(mode === 'single-shot' ? { mode } : {}),
    });
  } catch (error) {
    // A misconfiguration turns authoring off (fail closed); the message names variables, never values.
    console.error(`Studio authoring is off: ${error instanceof Error ? error.message : 'error'}`);
    return undefined;
  }
}
