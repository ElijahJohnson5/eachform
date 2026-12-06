/**
 * Props of the review request page (src/actions/console_reviews.rs `ReviewDetail`, with the
 * review facts of src/actions/studio_review.rs and the status of publication_status.rs).
 * tests/ui_reviews.rs asserts the wire shape these rely on.
 */
import type { ReviewRow, StudioState, UnreachableUi, Vocabulary } from '@/types/index.ts';
import type { PolicyReading } from '@/types/policy.ts';

export interface ReviewFacts {
  version: string;
  description: string | null;
  pages: {
    id: string;
    slug: string;
    title: string;
    navigation: string | null;
    audience: string[] | null;
    labels: string[];
  }[];
  collections: {
    name: string;
    description: string | null;
    version: number;
    accessClass: string | null;
    anchor: string | null;
    fields: string[];
    operations: string[];
  }[];
  permissions: { name: string; description: string | null }[];
  resources: string[];
  actions: string[];
  hostDecides: boolean;
  /** UI the runtime would always withhold once published (absent from older control planes). */
  unreachable?: UnreachableUi[];
}

export interface EvidenceRow {
  digest: string;
  hook: string;
  suite: { revision: number; digest: string; cases: number };
  outcome: 'passed' | 'failed';
  passed: number;
  total: number;
}

/** Whether provider tests admit a guard-bearing revision (ADR-0026). */
export interface EvidenceStatus {
  state: string;
  evidence?: EvidenceRow[];
  code?: string;
  reason?: string;
}

export interface PublicationStatus {
  state: StudioState;
  reason: string | null;
  nextStep: string | null;
  observedGeneration: number | null;
  evidence?: EvidenceStatus | null;
  guards?: { hook: string; state: string; generation: number; message: string | null }[];
}

export interface ReviewDetail {
  request: ReviewRow;
  status: PublicationStatus;
  review: ReviewFacts;
  base: { version: string; artifactDigest: string } | null;
  current: { version: string; artifactDigest: string; enabled: boolean } | null;
  pages: {
    id: string;
    slug: string;
    title: string;
    navigation: string | null;
    audience: string[] | null;
    tree: unknown;
  }[];
  slots: string[];
  fixtures: unknown;
  hooks: string[];
  freshness: { current: boolean; changed: string[] } | null;
  decision: { artifactDigest: string; bindingDigest: string; evidence: string[] };
  decidedBy: string | null;
  binding: Record<string, unknown>;
  /** How the publish policy decided the request, when it was decided under one. */
  policy: PolicyReading | null;
  /** The region layouts it adds, changes or removes (`region.replace` facts, ADR-0031). */
  regions: unknown[];
  /** The menus it arranges (`navigation.arrange` and `navigation.hide` facts, ADR-0041). */
  menus: unknown[];
  /** For a restore: the earlier revision it brings back and when it was approved and running. */
  restore: { version: string; approvedAt: string | null; installedAt: string | null } | null;
  /** The host's descriptions of the permissions and capabilities it uses. */
  vocabulary: Vocabulary;
}

/** A refused decision, flashed back to the request page (src/http/handlers/review_approvals.rs). */
export interface DecisionProblem {
  code: string;
  message: string;
  details: { changed?: string[]; state?: string } | null;
}

export function isDecisionProblem(value: unknown): value is DecisionProblem {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { code?: unknown }).code === 'string' &&
    typeof (value as { message?: unknown }).message === 'string'
  );
}
