/**
 * Props of the cross-organization overview (src/http/handlers/dashboard.rs `ShowProps`, serde
 * camelCase); tests/dashboard.rs asserts the wire shape.
 */
import type { EnvironmentHealth } from '@/components/environment-health.tsx';
import type { AuditLine, BuildState, Role } from '@/types/index.ts';

export interface ApplicationOverview {
  slug: string;
  name: string;
  featureCount: number;
  pendingReviews: number;
  environments: EnvironmentHealth[];
}

export interface OrganizationOverview {
  slug: string;
  name: string;
  role: Role;
  canApprove: boolean;
  applications: ApplicationOverview[];
  awaitingApproval: {
    app: string;
    feature: string | null;
    version: string;
    digest: string;
    buildRunId: string;
    createdAt: string;
  }[];
  recentBuilds: {
    id: string;
    app: string;
    feature: string | null;
    revision: number | null;
    environment: string | null;
    state: BuildState;
    createdAt: string;
    finishedAt: string | null;
  }[];
  activity: {
    id: string;
    action: string;
    sentence: string;
    link: AuditLine['link'];
    actor: string;
    app: string | null;
    environment: string | null;
    subjectType: string;
    reason: string | null;
    createdAt: string;
  }[];
}
