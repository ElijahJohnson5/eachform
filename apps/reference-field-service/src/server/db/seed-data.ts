// Demo data with stable ids. Tests and local development rely on these values.
import type { JobKind, JobStatus, Role } from './schema.ts';

/** Password of every seeded user (local development only). */
export const DEMO_PASSWORD = 'field-service-demo';

export const TENANTS = {
  acme: { id: 'org_acme', externalId: 'tenant-a', name: 'Acme Solar Installations' },
  birch: { id: 'org_birch', externalId: 'tenant-b', name: 'Birch Mechanical Services' },
  // No jobs: an organization where the consultant below is a member but not an administrator.
  cedar: { id: 'org_cedar', externalId: 'tenant-c', name: 'Cedar Roofing Cooperative' },
} as const;

interface SeedUser {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly tenantId: string;
  readonly role: Role;
  /** Dev API token for this user (seeded; never use fixed tokens outside local development). */
  readonly apiToken: string;
}

export const USERS = {
  acmeAdmin: {
    id: 'usr_acme_admin',
    email: 'admin@acme.test',
    name: 'Ada Admin',
    tenantId: TENANTS.acme.id,
    role: 'admin',
    apiToken: 'fst_dev_acme_admin',
  },
  acmeSupervisor: {
    id: 'usr_acme_supervisor',
    email: 'supervisor@acme.test',
    name: 'Sam Supervisor',
    tenantId: TENANTS.acme.id,
    role: 'supervisor',
    apiToken: 'fst_dev_acme_supervisor',
  },
  acmeTech1: {
    id: 'usr_acme_tech1',
    email: 'tech1@acme.test',
    name: 'Tara Technician',
    tenantId: TENANTS.acme.id,
    role: 'technician',
    apiToken: 'fst_dev_acme_tech1',
  },
  acmeTech2: {
    id: 'usr_acme_tech2',
    email: 'tech2@acme.test',
    name: 'Theo Technician',
    tenantId: TENANTS.acme.id,
    role: 'technician',
    apiToken: 'fst_dev_acme_tech2',
  },
  birchAdmin: {
    id: 'usr_birch_admin',
    email: 'admin@birch.test',
    name: 'Bea Admin',
    tenantId: TENANTS.birch.id,
    role: 'admin',
    apiToken: 'fst_dev_birch_admin',
  },
  birchSupervisor: {
    id: 'usr_birch_supervisor',
    email: 'supervisor@birch.test',
    name: 'Ben Supervisor',
    tenantId: TENANTS.birch.id,
    role: 'supervisor',
    apiToken: 'fst_dev_birch_supervisor',
  },
  birchTech1: {
    id: 'usr_birch_tech1',
    email: 'tech1@birch.test',
    name: 'Bo Technician',
    tenantId: TENANTS.birch.id,
    role: 'technician',
    apiToken: 'fst_dev_birch_tech1',
  },
  // Belongs to several organizations (see EXTRA_MEMBERSHIPS); signs in to Acme, the first.
  consultant: {
    id: 'usr_consultant',
    email: 'consultant@fieldops.test',
    name: 'Cass Consultant',
    tenantId: TENANTS.acme.id,
    role: 'admin',
    apiToken: 'fst_dev_consultant',
  },
} as const satisfies Record<string, SeedUser>;

interface SeedMembership {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: Role;
}

/** Memberships beyond each user's first (sign-in) organization, in creation order. */
export const EXTRA_MEMBERSHIPS = [
  { userId: USERS.consultant.id, tenantId: TENANTS.birch.id, role: 'admin' },
  { userId: USERS.consultant.id, tenantId: TENANTS.cedar.id, role: 'supervisor' },
] as const satisfies readonly SeedMembership[];

/** A seeded token that has been revoked (authentication must fail). */
export const REVOKED_API_TOKEN = 'fst_dev_acme_revoked';

interface SeedJob {
  readonly id: string;
  readonly tenantId: string;
  readonly title: string;
  readonly kind: JobKind;
  readonly valueCents: number;
  readonly status: JobStatus;
  readonly customerName: string;
  readonly siteAddress: string;
  readonly scheduledFor: string;
  readonly assignedTechnicianId: string | null;
}

export const JOBS = {
  // Acme (tenant-a)
  acmeCommercialHigh: {
    id: 'job_acme_commercial_high',
    tenantId: TENANTS.acme.id,
    title: 'Rooftop array installation, 48 panels',
    kind: 'commercial',
    valueCents: 750_000,
    status: 'in_progress',
    customerName: 'Harbor Logistics Warehouse',
    siteAddress: '12 Pier Road, Portsmouth',
    scheduledFor: '2026-12-01',
    assignedTechnicianId: USERS.acmeTech1.id,
  },
  acmeCommercialAtThreshold: {
    id: 'job_acme_commercial_threshold',
    tenantId: TENANTS.acme.id,
    title: 'Carport canopy installation',
    kind: 'commercial',
    valueCents: 500_000,
    status: 'scheduled',
    customerName: 'Northside Medical Center',
    siteAddress: '400 Elm Street, Dover',
    scheduledFor: '2026-12-03',
    assignedTechnicianId: USERS.acmeTech1.id,
  },
  acmeCommercialLow: {
    id: 'job_acme_commercial_low',
    tenantId: TENANTS.acme.id,
    title: 'Inverter replacement',
    kind: 'commercial',
    valueCents: 320_000,
    status: 'scheduled',
    customerName: 'Corner Bakery Ltd',
    siteAddress: '8 Market Square, Dover',
    scheduledFor: '2026-12-04',
    assignedTechnicianId: USERS.acmeTech2.id,
  },
  acmeStandardHigh: {
    id: 'job_acme_standard_high',
    tenantId: TENANTS.acme.id,
    title: 'Residential system with battery storage',
    kind: 'standard',
    valueCents: 910_000,
    status: 'in_progress',
    customerName: 'J. Alvarez',
    siteAddress: '27 Birchwood Lane, Exeter',
    scheduledFor: '2026-12-02',
    assignedTechnicianId: USERS.acmeTech1.id,
  },
  acmeStandardUnassigned: {
    id: 'job_acme_standard_unassigned',
    tenantId: TENANTS.acme.id,
    title: 'Annual panel inspection',
    kind: 'standard',
    valueCents: 18_500,
    status: 'scheduled',
    customerName: 'M. Chen',
    siteAddress: '3 Orchard Close, Exeter',
    scheduledFor: '2026-12-08',
    assignedTechnicianId: null,
  },
  acmeCompleted: {
    id: 'job_acme_completed',
    tenantId: TENANTS.acme.id,
    title: 'Monitoring gateway install',
    kind: 'commercial',
    valueCents: 610_000,
    status: 'completed',
    customerName: 'Riverside School',
    siteAddress: '1 College Way, Exeter',
    scheduledFor: '2026-11-24',
    assignedTechnicianId: USERS.acmeTech2.id,
  },
  // Birch (tenant-b)
  birchCommercialHigh: {
    id: 'job_birch_commercial_high',
    tenantId: TENANTS.birch.id,
    title: 'Rooftop HVAC unit replacement',
    kind: 'commercial',
    valueCents: 750_000,
    status: 'in_progress',
    customerName: 'Lakeside Offices',
    siteAddress: '90 Shore Drive, Bristol',
    scheduledFor: '2026-12-01',
    assignedTechnicianId: USERS.birchTech1.id,
  },
  birchCommercialLow: {
    id: 'job_birch_commercial_low',
    tenantId: TENANTS.birch.id,
    title: 'Thermostat retrofit',
    kind: 'commercial',
    valueCents: 240_000,
    status: 'scheduled',
    customerName: 'Grand Hotel',
    siteAddress: '5 Promenade, Bristol',
    scheduledFor: '2026-12-05',
    assignedTechnicianId: USERS.birchTech1.id,
  },
  birchStandard: {
    id: 'job_birch_standard',
    tenantId: TENANTS.birch.id,
    title: 'Boiler service',
    kind: 'standard',
    valueCents: 22_000,
    status: 'scheduled',
    customerName: 'P. Okafor',
    siteAddress: '14 Hill Street, Bath',
    scheduledFor: '2026-12-06',
    assignedTechnicianId: USERS.birchTech1.id,
  },
} as const satisfies Record<string, SeedJob>;

interface SeedPhoto {
  readonly id: string;
  readonly tenantId: string;
  readonly jobId: string;
  readonly caption: string;
  readonly uploadedBy: string;
  readonly verifiedBy: string | null;
}

/** Synthetic photo references: there is no image behind `storageKey`. */
export const PHOTOS: readonly SeedPhoto[] = [
  {
    id: 'pho_acme_high_1',
    tenantId: TENANTS.acme.id,
    jobId: JOBS.acmeCommercialHigh.id,
    caption: 'Mounting rails before panels',
    uploadedBy: USERS.acmeTech1.id,
    verifiedBy: USERS.acmeSupervisor.id,
  },
  {
    id: 'pho_acme_high_2',
    tenantId: TENANTS.acme.id,
    jobId: JOBS.acmeCommercialHigh.id,
    caption: 'Array wiring at combiner box',
    uploadedBy: USERS.acmeTech1.id,
    verifiedBy: USERS.acmeSupervisor.id,
  },
  {
    id: 'pho_acme_high_3',
    tenantId: TENANTS.acme.id,
    jobId: JOBS.acmeCommercialHigh.id,
    caption: 'Inverter label',
    uploadedBy: USERS.acmeTech1.id,
    verifiedBy: null,
  },
  {
    id: 'pho_acme_standard_1',
    tenantId: TENANTS.acme.id,
    jobId: JOBS.acmeStandardHigh.id,
    caption: 'Battery cabinet',
    uploadedBy: USERS.acmeTech1.id,
    verifiedBy: USERS.acmeSupervisor.id,
  },
  {
    id: 'pho_birch_high_1',
    tenantId: TENANTS.birch.id,
    jobId: JOBS.birchCommercialHigh.id,
    caption: 'Old unit removed',
    uploadedBy: USERS.birchTech1.id,
    verifiedBy: null,
  },
];
