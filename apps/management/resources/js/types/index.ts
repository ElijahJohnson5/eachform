/**
 * Props the Rust handlers send (src/http/web.rs, src/http/handlers/*.rs). Structs the handlers
 * define are camelCase (`#[serde(rename_all = "camelCase")]`); models serialized as they are
 * (Credential, RuntimeInstance, ExternalTenant, AuditEvent, Feature, ArtifactFile) keep their
 * snake_case columns. Nothing generates these types; the Rust tests in tests/ui_*.rs assert the
 * wire shape they rely on.
 */

export type Role = 'owner' | 'engineer' | 'publisher' | 'viewer';

export interface Abilities {
  registerContracts: boolean;
  activateContracts: boolean;
  pushDrafts: boolean;
  startBuilds: boolean;
  approve: boolean;
  install: boolean;
  manageCredentials: boolean;
  manageEnvironments: boolean;
  manageMembers: boolean;
}

/** The organization a page belongs to and what the user may do there. */
export interface OrgContext {
  slug: string;
  name: string;
  role: Role;
  can: Abilities;
}

export interface AppRef {
  slug: string;
  name: string;
}

export interface EnvironmentRef {
  name: string;
  isTest: boolean;
  leaseSeconds: number;
  lastGeneration: number;
}

/** Shared props (HandleInertiaRequests::share). */
export interface SharedProps {
  name: string;
  status: string | null;
  auth: { id: number; name: string; email: string } | null;
  organizations: { slug: string; name: string; role: Role }[];
  [key: string]: unknown;
}

export type BuildState =
  | 'queued'
  | 'leased'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'expired';

export interface Credential {
  id: string;
  kind: 'user_token' | 'runtime' | 'build_worker' | 'studio_broker';
  organization_id: string | null;
  user_id: number | null;
  environment_id: string | null;
  name: string;
  prefix: string;
  scopes: string[];
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  created_by: number | null;
  created_at: string;
}

export interface IssuedToken {
  name: string;
  prefix: string;
  token: string;
}

export interface ExternalTenant {
  id: string;
  external_id: string;
  studio_enabled: boolean;
  name: string | null;
  created_at: string;
}

export interface RuntimeInstance {
  id: string;
  instance_id: string;
  runtime_version: string;
  state: 'active' | 'expired' | 'unknown' | 'error';
  active_generation: number | null;
  active_snapshot: string | null;
  previous_generation: number | null;
  last_error: { code?: string; message?: string; generation?: number } | null;
  kill_switch: { digest?: string; entries?: number } | null;
  observed_at: string;
  last_seen_at: string;
}

export interface Feature {
  id: string;
  slug: string;
  created_at: string;
}

export interface BuildTarget {
  name: string;
  hasActiveContract: boolean;
}

export interface Evidence {
  outcome: string | null;
  testsPassed: number;
  testsFailed: number;
  reproducible: boolean | null;
}
