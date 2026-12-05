/**
 * Props of the review request page (src/actions/console_reviews.rs `ReviewDetail`, with the
 * review facts of src/actions/studio_review.rs and the status of publication_status.rs).
 * tests/ui_reviews.rs asserts the wire shape these rely on.
 */
import type { ReviewRow, StudioState } from '@/types/index.ts';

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
