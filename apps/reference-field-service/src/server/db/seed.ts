import 'server-only';
import { sql } from 'drizzle-orm';

import { hashPassword } from '../auth/password.ts';
import { hashSecret } from '../auth/secrets.ts';
import type { Database } from './client.ts';
import { apiTokens, jobPhotos, jobs, memberships, tenants, users } from './schema.ts';
import {
  DEMO_PASSWORD,
  EXTRA_MEMBERSHIPS,
  JOBS,
  PHOTOS,
  REVOKED_API_TOKEN,
  TENANTS,
  USERS,
} from './seed-data.ts';

// scrypt is deliberately slow; tests reseed often, so hash the demo password once per process.
let demoPasswordHash: Promise<string> | undefined;

const SEEDED_AT = new Date('2026-11-20T09:00:00Z');

/** Replaces all data with the demo organizations, users, tokens, jobs and photos. */
export async function seed(db: Database): Promise<void> {
  demoPasswordHash ??= hashPassword(DEMO_PASSWORD);
  const passwordHash = await demoPasswordHash;

  await db.transaction(async (tx) => {
    await tx.execute(
      sql`TRUNCATE action_audit_events, job_approvals, job_checklists, job_photos, jobs, api_tokens, sessions, memberships, users, tenants CASCADE`,
    );
    // Feature records and stored action results (Eachform, migration 0005) belong to the data.
    await tx.execute(sql`TRUNCATE eachform.feature_storage`);
    await tx.insert(tenants).values(Object.values(TENANTS));
    const seedUsers = Object.values(USERS);
    await tx
      .insert(users)
      .values(seedUsers.map(({ id, email, name }) => ({ id, email, name, passwordHash })));
    await tx.insert(memberships).values([
      ...seedUsers.map((u, i) => ({
        id: `mem_${u.id.slice('usr_'.length)}`,
        tenantId: u.tenantId,
        userId: u.id,
        role: u.role,
        // Deterministic order for "first membership" at login.
        createdAt: new Date(SEEDED_AT.getTime() + i * 1000),
      })),
      ...EXTRA_MEMBERSHIPS.map((m, i) => ({
        id: `mem_${m.userId.slice('usr_'.length)}_${m.tenantId.slice('org_'.length)}`,
        tenantId: m.tenantId,
        userId: m.userId,
        role: m.role,
        createdAt: new Date(SEEDED_AT.getTime() + (seedUsers.length + i) * 1000),
      })),
    ]);
    await tx.insert(apiTokens).values([
      ...seedUsers.map((u) => ({
        id: `tok_${u.id.slice('usr_'.length)}`,
        tenantId: u.tenantId,
        userId: u.id,
        name: 'Development token',
        tokenHash: hashSecret(u.apiToken),
      })),
      {
        id: 'tok_acme_revoked',
        tenantId: USERS.acmeAdmin.tenantId,
        userId: USERS.acmeAdmin.id,
        name: 'Revoked development token',
        tokenHash: hashSecret(REVOKED_API_TOKEN),
        revokedAt: SEEDED_AT,
      },
    ]);
    await tx.insert(jobs).values(
      Object.values(JOBS).map((job) => ({
        id: job.id,
        tenantId: job.tenantId,
        title: job.title,
        kind: job.kind,
        valueCents: job.valueCents,
        status: job.status,
        customerName: job.customerName,
        siteAddress: job.siteAddress,
        scheduledFor: job.scheduledFor,
        assignedTechnicianId: job.assignedTechnicianId,
        completedAt: job.status === 'completed' ? new Date('2026-11-24T16:30:00Z') : null,
        completedBy: job.status === 'completed' ? job.assignedTechnicianId : null,
      })),
    );
    await tx.insert(jobPhotos).values(
      PHOTOS.map((photo, i) => {
        const tenant = Object.values(TENANTS).find((t) => t.id === photo.tenantId);
        const uploadedAt = new Date(SEEDED_AT.getTime() + i * 60_000);
        return {
          id: photo.id,
          tenantId: photo.tenantId,
          jobId: photo.jobId,
          storageKey: `synthetic/${tenant?.externalId ?? photo.tenantId}/${photo.jobId}/${photo.id}.jpg`,
          caption: photo.caption,
          uploadedBy: photo.uploadedBy,
          uploadedAt,
          verified: photo.verifiedBy !== null,
          verifiedBy: photo.verifiedBy,
          verifiedAt: photo.verifiedBy === null ? null : new Date(uploadedAt.getTime() + 3_600_000),
        };
      }),
    );
  });
}
