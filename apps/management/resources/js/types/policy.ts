/**
 * Props of the publish policy page (src/actions/console_policy.rs `PolicyPage`) and of a
 * decision's page (src/actions/console_decisions.rs). tests/ui_policy.rs asserts the wire shape.
 */
import type { Outcome, PresetName, PublishPolicy } from '@/lib/policy.ts';
import type { TenantRef } from '@/types/index.ts';

export interface PolicyPageData {
  current: {
    environment: string;
    revision: number | null;
    digest: string;
    systemActor: string;
    authoredBy: number | null;
    updatedAt: string | null;
    policy: PublishPolicy;
  };
  presets: Partial<Record<PresetName, PublishPolicy>>;
  actions: { name: string; description: string; meaning: string | null; permissions: string[] }[];
  tenants: TenantRef[];
  readiness: {
    contract: string | null;
    catalog: { digest: string; registeredAt: string } | null;
    permits: boolean;
  };
  revisions: {
    revision: number;
    digest: string;
    preset: string;
    author: string | null;
    createdAt: string;
    policy: PublishPolicy;
  }[];
  decisions: number;
}

export type DecisionOutcome = Outcome;

/** One decision (src/actions/console_decisions.rs `DecisionRow`). */
export interface DecisionRow {
  id: string;
  environment: string;
  tenant: TenantRef;
  feature: string;
  version: string;
  kind: 'publish' | 'rollback';
  outcome: Outcome;
  decidedBy: 'policy' | 'provider';
  actor: string | null;
  rules: string[];
  reasons: string[];
  /** The same reasons, phrased for the provider (policy decisions only). */
  why: ReasonLine[];
  alternatives: string[];
  refusal: string | null;
  request: string | null;
  at: string;
}

export interface FactLine {
  fact: string;
  subject: string;
  summary: string;
  outcome: Outcome;
  rule: string | null;
  floor: string | null;
}

/** Why the policy reached its outcome (src/actions/console_reasons.rs `ReasonLine`). */
export interface ReasonLine {
  code: string;
  summary: string | null;
  rule: string | null;
  floor: string | null;
  message: string | null;
}

export interface PolicyReading {
  decision: DecisionRow;
  facts: FactLine[];
  reasons: ReasonLine[];
  policy: { revision: number | null; preset: string | null; digest: string };
  factsUnavailable: string | null;
}

export interface DecisionDetail {
  reading: PolicyReading;
  trail: DecisionRow[];
  artifactDigest: string;
  bindingDigest: string | null;
  changeFactsDigest: string | null;
  inputs: Record<string, unknown> | null;
  evidence: Record<string, unknown> | null;
}

/** A simulation flashed back to the policy page (src/actions/console_policy.rs). */
export interface SimulationView {
  policyDigest: string;
  currentDigest: string;
  considered: number;
  permit: number;
  review: number;
  deny: number;
  withoutFacts: number;
  changed: {
    decision: string;
    request: string | null;
    tenant: TenantRef;
    feature: string;
    version: string;
    kind: 'publish' | 'rollback';
    recorded: Outcome;
    simulated: Outcome;
    at: string;
  }[];
}

export function isSimulation(value: unknown): value is SimulationView {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { considered?: unknown }).considered === 'number' &&
    Array.isArray((value as { changed?: unknown }).changed)
  );
}
