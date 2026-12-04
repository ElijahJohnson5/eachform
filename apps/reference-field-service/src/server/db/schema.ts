// Drizzle table definitions. Keep in sync with migrations/*.sql (the SQL is what runs).
import {
  bigint,
  boolean,
  date,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from 'drizzle-orm/pg-core';

export const membershipRole = pgEnum('membership_role', ['technician', 'supervisor', 'admin']);
export const jobKind = pgEnum('job_kind', ['commercial', 'standard']);
export const jobStatus = pgEnum('job_status', ['scheduled', 'in_progress', 'completed']);

export type Role = (typeof membershipRole.enumValues)[number];
export type JobKind = (typeof jobKind.enumValues)[number];
export type JobStatus = (typeof jobStatus.enumValues)[number];

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const tenants = pgTable('tenants', {
  id: text('id').primaryKey(),
  externalId: text('external_id').notNull().unique(),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  createdAt: createdAt(),
});

export const memberships = pgTable(
  'memberships',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    role: membershipRole('role').notNull(),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.tenantId, t.userId)],
);

export const sessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id),
  createdAt: createdAt(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const apiTokens = pgTable('api_tokens', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id),
  userId: text('user_id')
    .notNull()
    .references(() => users.id),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  createdAt: createdAt(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
});

export const jobs = pgTable('jobs', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id),
  title: text('title').notNull(),
  kind: jobKind('kind').notNull(),
  valueCents: integer('value_cents').notNull(),
  status: jobStatus('status').notNull().default('scheduled'),
  customerName: text('customer_name').notNull(),
  siteAddress: text('site_address').notNull(),
  scheduledFor: date('scheduled_for').notNull(),
  assignedTechnicianId: text('assigned_technician_id').references(() => users.id),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  completedBy: text('completed_by').references(() => users.id),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const jobPhotos = pgTable('job_photos', {
  id: text('id').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id),
  jobId: text('job_id')
    .notNull()
    .references(() => jobs.id),
  storageKey: text('storage_key').notNull(),
  caption: text('caption').notNull().default(''),
  uploadedBy: text('uploaded_by')
    .notNull()
    .references(() => users.id),
  uploadedAt: timestamp('uploaded_at', { withTimezone: true }).notNull().defaultNow(),
  verified: boolean('verified').notNull().default(false),
  verifiedBy: text('verified_by').references(() => users.id),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
});

export const jobChecklists = pgTable('job_checklists', {
  jobId: text('job_id')
    .primaryKey()
    .references(() => jobs.id),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id),
  completedBy: text('completed_by')
    .notNull()
    .references(() => users.id),
  completedAt: timestamp('completed_at', { withTimezone: true }).notNull().defaultNow(),
});

export const jobApprovals = pgTable('job_approvals', {
  jobId: text('job_id')
    .primaryKey()
    .references(() => jobs.id),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id),
  approvedBy: text('approved_by')
    .notNull()
    .references(() => users.id),
  approvedAt: timestamp('approved_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Internal notes on a job (migration 0007), idempotent per organization and request key. */
export const jobNotes = pgTable(
  'job_notes',
  {
    id: text('id').primaryKey(),
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    jobId: text('job_id')
      .notNull()
      .references(() => jobs.id),
    authorId: text('author_id')
      .notNull()
      .references(() => users.id),
    body: text('body').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: createdAt(),
  },
  (table) => [unique().on(table.tenantId, table.idempotencyKey)],
);

export type JobNote = typeof jobNotes.$inferSelect;

/** Append-only audit log of host actions (migration 0004). */
export const actionAuditEvents = pgTable('action_audit_events', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  tenantExternalId: text('tenant_external_id').notNull(),
  actorId: text('actor_id').notNull(),
  action: text('action').notNull(),
  actionVersion: text('action_version').notNull(),
  trigger: jsonb('trigger'),
  inputDigest: text('input_digest').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  outcome: text('outcome').notNull(),
  code: text('code'),
  traceId: text('trace_id').notNull(),
  diagnosticId: text('diagnostic_id'),
  durationMs: integer('duration_ms'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Host-local enforcement state of a mandatory guard per organization and hook (migration 0008). */
export const guardEnforcement = pgTable(
  'guard_enforcement',
  {
    tenantId: text('tenant_id')
      .notNull()
      .references(() => tenants.id),
    hook: text('hook').notNull(),
    state: text('state', { enum: ['open', 'staging', 'blocked', 'suspended'] }).notNull(),
    generation: bigint('generation', { mode: 'number' }).notNull().default(0),
    guardSet: text('guard_set'),
    guards: jsonb('guards').$type<readonly GuardRef[]>().notNull().default([]),
    candidateGeneration: bigint('candidate_generation', { mode: 'number' }),
    candidateGuardSet: text('candidate_guard_set'),
    candidateGuards: jsonb('candidate_guards').$type<readonly GuardRef[]>(),
    fleet: text('fleet').array().notNull(),
    message: text('message'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.hook] })],
);

/** A guard of a guard set: the feature and the exact artifact digest. */
export interface GuardRef {
  readonly feature: string;
  readonly artifact: string;
}

/** The latest readiness attestation of each fleet member (migration 0008). */
export const guardReadiness = pgTable(
  'guard_readiness',
  {
    tenantId: text('tenant_id').notNull(),
    hook: text('hook').notNull(),
    member: text('member').notNull(),
    instance: text('instance').notNull(),
    boot: text('boot').notNull(),
    generation: bigint('generation', { mode: 'number' }).notNull(),
    guardSet: text('guard_set').notNull(),
    leaseNotAfter: bigint('lease_not_after', { mode: 'number' }).notNull(),
    challenge: text('challenge').notNull(),
    attestation: text('attestation').notNull(),
    attestedAt: timestamp('attested_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.hook, t.member] })],
);

/** One row per completion committed through a guard fleet (migration 0008). */
export const guardCompletionReceipts = pgTable('guard_completion_receipts', {
  receiptSha256: text('receipt_sha256').primaryKey(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id),
  jobId: text('job_id')
    .notNull()
    .references(() => jobs.id),
  hook: text('hook').notNull(),
  member: text('member').notNull(),
  instance: text('instance').notNull(),
  boot: text('boot').notNull(),
  generation: bigint('generation', { mode: 'number' }).notNull(),
  guardSet: text('guard_set').notNull(),
  traceId: text('trace_id').notNull(),
  receipt: text('receipt').notNull(),
  completedBy: text('completed_by')
    .notNull()
    .references(() => users.id),
  createdAt: createdAt(),
});

/** Append-only audit of rollout steps (migration 0008). */
export const guardEnforcementEvents = pgTable('guard_enforcement_events', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  tenantId: text('tenant_id')
    .notNull()
    .references(() => tenants.id),
  hook: text('hook').notNull(),
  event: text('event').notNull(),
  state: text('state').notNull(),
  generation: bigint('generation', { mode: 'number' }),
  guardSet: text('guard_set'),
  detail: text('detail'),
  operator: text('operator').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
});

export type GuardEnforcement = typeof guardEnforcement.$inferSelect;
export type GuardReadiness = typeof guardReadiness.$inferSelect;

export type Job = typeof jobs.$inferSelect;
export type JobChecklist = typeof jobChecklists.$inferSelect;
export type JobApproval = typeof jobApprovals.$inferSelect;
export type JobPhoto = typeof jobPhotos.$inferSelect;
export type Tenant = typeof tenants.$inferSelect;
export type ActionAuditRow = typeof actionAuditEvents.$inferSelect;
