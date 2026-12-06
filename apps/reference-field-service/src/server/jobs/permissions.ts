import type { Role } from '../db/schema.ts';

interface ActorLike {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: Role;
}

interface JobLike {
  readonly tenantId: string;
  readonly assignedTechnicianId: string | null;
}

/** Supervisors and admins see every job in their organization. */
export function seesAllTenantJobs(role: Role): boolean {
  return role === 'supervisor' || role === 'admin';
}

/**
 * Technicians see and complete the jobs assigned to them; supervisors and admins see and
 * complete every job of their organization. Nobody sees another organization's jobs.
 */
export function canAccessJob(actor: ActorLike, job: JobLike): boolean {
  if (job.tenantId !== actor.tenantId) return false;
  return seesAllTenantJobs(actor.role) || job.assignedTechnicianId === actor.userId;
}

/** Supervisors and admins approve jobs. Technicians can't, not even their own. */
export function canApproveJobs(role: Role): boolean {
  return role === 'supervisor' || role === 'admin';
}

/** Supervisors and admins see the team page (who is in the organization, with their roles). */
export function canSeeTeam(role: Role): boolean {
  return role === 'supervisor' || role === 'admin';
}

/**
 * Supervisors and admins open feature pages (organization-wide views under /custom). Technicians
 * work from their own job list.
 */
export function canOpenFeaturePages(role: Role): boolean {
  return role === 'supervisor' || role === 'admin';
}
