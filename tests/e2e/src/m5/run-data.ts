// What an M5′ report is derived from: rows the control plane already records (Studio
// conversations, turns and drafts; publication requests and policy decisions; installations,
// signed snapshots and runtime acknowledgements; the audit log) plus the run's freeze manifest
// and the frozen-host checks the run's stack wrote. No stopwatch: every time is a row's timestamp.
import type { FrozenPart, PartDigests } from './freeze.ts';

export interface FeatureRow {
  readonly id: string;
  readonly slug: string;
  /** The tenant's own name for it (tenant-owned features), else the slug. */
  readonly name: string;
  /** External tenant id of the owner; undefined for provider features. */
  readonly ownerTenant: string | undefined;
}

export interface ConversationRow {
  readonly id: string;
  readonly featureId: string;
  readonly createdAt: Date;
}

export interface TurnRow {
  readonly conversationId: string;
  readonly author: 'admin' | 'studio';
  readonly kind: string;
  /** The admin's message, or what Studio said it could not do (`unsupported`, `invalid`). */
  readonly text: string;
  readonly createdAt: Date;
}

export interface AuthoringTurnRow {
  readonly conversationId: string;
  readonly kind: 'model' | 'edit';
  readonly status: 'running' | 'saved' | 'failed';
  readonly failure: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface DraftRow {
  readonly conversationId: string;
  readonly version: number;
  readonly createdAt: Date;
}

export interface RequestRow {
  readonly id: string;
  readonly featureId: string;
  readonly tenant: string;
  readonly kind: string;
  readonly version: string;
  readonly state: string;
  readonly createdAt: Date;
  readonly decidedAt: Date | null;
}

export interface DecisionRow {
  readonly id: string;
  readonly featureId: string;
  readonly requestId: string | null;
  readonly kind: string;
  readonly outcome: 'permit' | 'review' | 'deny';
  readonly rules: readonly string[];
  readonly actorKind: 'policy' | 'user';
  /** The deciding user's email for `user` decisions. */
  readonly decidedBy: string | null;
  readonly createdAt: Date;
}

export interface SnapshotRow {
  readonly generation: number;
  readonly createdAt: Date;
  readonly installations: readonly { readonly tenant: string; readonly feature: string }[];
}

export interface AckRow {
  readonly createdAt: Date;
  readonly state: string;
  readonly generation: number | null;
}

/** An audit event by a person (Console session, CLI token or console operator). */
export interface HumanAuditRow {
  readonly action: string;
  readonly actorType: string;
  readonly actor: string;
  readonly subjectType: string;
  readonly subjectId: string;
  /** One request's events share a trace: an approval's installation is part of the approval. */
  readonly trace: string;
  readonly createdAt: Date;
}

export interface InstallationRow {
  readonly id: string;
  readonly featureId: string;
  readonly tenant: string;
}

/** A frozen-host check the run's stack recorded (`up` re-measures every minute). */
export interface FrozenCheck {
  readonly at: Date;
  readonly changed: readonly FrozenPart[];
}

export interface FreezeFacts {
  readonly recordedAt: Date;
  readonly parts: PartDigests;
  readonly policyDigest: string;
  readonly model: string;
}

export interface PolicyRevisionRow {
  readonly revision: number;
  readonly digest: string;
  readonly preset: string;
  readonly createdAt: Date;
}

export interface RunData {
  readonly tenant: string;
  readonly freeze: FreezeFacts;
  readonly features: readonly FeatureRow[];
  readonly conversations: readonly ConversationRow[];
  readonly turns: readonly TurnRow[];
  readonly authoringTurns: readonly AuthoringTurnRow[];
  readonly drafts: readonly DraftRow[];
  readonly requests: readonly RequestRow[];
  readonly decisions: readonly DecisionRow[];
  readonly installations: readonly InstallationRow[];
  readonly snapshots: readonly SnapshotRow[];
  readonly acks: readonly AckRow[];
  readonly humanAudit: readonly HumanAuditRow[];
  readonly policyRevisions: readonly PolicyRevisionRow[];
  /** Contract activations and catalog registrations after the freeze (host contract changes). */
  readonly contractChanges: readonly { readonly action: string; readonly createdAt: Date }[];
  readonly frozenChecks: readonly FrozenCheck[];
  /** Frozen parts that differ from the freeze when the report is made. */
  readonly changedAtReport: readonly FrozenPart[];
}
