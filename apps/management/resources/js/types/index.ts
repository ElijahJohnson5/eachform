/**
 * Props the Rust handlers send (src/http/web.rs, src/http/handlers/*.rs). Structs the handlers
 * define are camelCase (`#[serde(rename_all = "camelCase")]`); models serialized as they are
 * (Credential, RuntimeInstance, ExternalTenant, AuditEvent, Feature, ArtifactFile) keep their
 * snake_case columns. Nothing generates these types; the Rust tests in tests/ui_*.rs assert the
 * wire shape they rely on.
 */

import type { ResolvedNavigationMenu } from '@eachform/react';

import type { DecisionRow, ReasonLine } from '@/types/policy.ts';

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

/** The Console navigation organization pages share (src/actions/console_nav.rs). */
export interface OrgNav {
  apps: AppNav[];
}

export interface AppNav {
  slug: string;
  name: string;
  environments: { name: string; isTest: boolean }[];
  pendingReviews: number;
}

/** Shared props (HandleInertiaRequests::share, and `nav` from the organization pages). */
/** Where the organization's feature slots and pages load and submit, and its main menu. */
export interface ConsoleEachform {
  slotEndpoint: string;
  pageEndpoint: string;
  pageSubmitEndpoint: string;
  /** Under it each feature page has its path: `/orgs/<org>/custom`. */
  pageBase: string;
  /** The rail's menu as the organization's profile arranges it; `null`: the rail's default. */
  menu: ResolvedNavigationMenu | null;
  /** Studio for this member while it is on (DF-8b, D8); `null` for viewers and without Studio. */
  studio: ConsoleStudio | null;
}

/** Studio's relay for this organization and what the member may do there. */
export interface ConsoleStudio {
  /** `/api/eachform/orgs/<org>/studio`. */
  endpoint: string;
  /** The binding the page was rendered for (`studioInstanceFor`). */
  instance: string;
  /** Owners and engineers: the Customize launcher and the drawer. */
  canAuthor: boolean;
  /** Owners, engineers and publishers. */
  canPublish: boolean;
  /** Studio's page mode, under the organization's settings. */
  page: string;
}

export interface SharedProps {
  name: string;
  status: string | null;
  auth: { id: number; name: string; email: string } | null;
  organizations: { slug: string; name: string; role: Role }[];
  nav?: OrgNav;
  /** The Console's own features, on an organization's pages while features are on. */
  eachform?: ConsoleEachform | null;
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
  /** A tenant's own feature's name (ADR-0033); null for yours. */
  display_name?: string | null;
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

export interface TenantRef {
  externalId: string;
  name: string | null;
}

/** A publication request's state in Studio's words (src/actions/publication_status.rs). */
export type StudioState =
  | 'awaiting_approval'
  | 'deploying'
  | 'blocked'
  | 'active'
  | 'replaced'
  | 'refused'
  | 'stale'
  | 'failed';

/** A tenant's installation of a feature (src/actions/feature_status.rs). */
export type InstallState = 'live' | 'deploying' | 'blocked' | 'turned_off' | 'not_installed';

/**
 * UI of an installed revision the runtime always withholds for a permission or for feature
 * records: a warning, never a refusal (src/actions/unreachable_ui/).
 */
export interface UnreachableUi {
  code: 'unreachable_ui';
  feature: string;
  kind: 'slot' | 'region' | 'menu' | 'page';
  /** The slot name, or the page id. */
  id: string;
  /** The catalog's label of the slot, or the page's title; else the id. */
  label: string;
  surface?: string;
  navigation: boolean;
  missing: { permission: string; cause: 'not_requested' | 'not_granted' }[];
  /** Feature records it needs that the installation does not grant (absent: none). */
  records?: MissingRecords[];
  message: string;
  remedy: string;
}

/** A collection a contribution cannot use as installed (src/actions/unreachable_ui/records.rs). */
export interface MissingRecords {
  collection: string;
  /** `false`: the installation does not grant the collection at all. */
  collectionGranted: boolean;
  /** The operations it needs that are not granted. */
  operations: string[];
  /** The operations granted on it now. */
  granted: string[];
}

/** The host's descriptions of permissions and capabilities (src/actions/console_vocabulary.rs). */
export interface Vocabulary {
  permissions: Record<string, string>;
  capabilities: Record<string, string>;
}

/** One difference against the tenant's installed revision (src/actions/studio_review.rs). */
export interface ReviewChange {
  kind: string;
  subject: string;
  before: unknown;
  after: unknown;
}

export interface ChangeSummary {
  changes: ReviewChange[];
  pageTitles: Record<string, string>;
  /** The host's description of each permission the changes name (src/actions/console_reviews.rs). */
  permissions: Record<string, string>;
  firstPublish: boolean;
}

export interface ReviewRow {
  id: string;
  environment: string;
  tenant: TenantRef;
  feature: string;
  /** A tenant's own feature's name (ADR-0033); null for yours. */
  featureName: string | null;
  version: string;
  kind: 'publish' | 'rollback';
  state: 'awaiting_approval' | 'approved' | 'refused' | 'superseded' | 'stale';
  studioState: StudioState | null;
  origin: 'offer' | 'studio_draft' | 'restore';
  requestedAt: string;
  decidedAt: string | null;
  reason: string | null;
  summary: ChangeSummary | null;
  /** Who made the last decision on a decided request. */
  decidedBy: 'policy' | 'provider' | null;
  /** Why the publish policy sent a waiting request to review, as sentences. */
  policyReasons: ReasonLine[];
}

/** What tenants did and what was decided (src/actions/console_activity.rs `ActivityEntry`). */
export interface ActivityEntry {
  kind:
    | 'auto_published'
    | 'auto_refused'
    | 'approved'
    | 'published'
    | 'installed'
    | 'updated'
    | 'turned_off'
    | 'rolled_back'
    | 'restored'
    | 'requested'
    | 'refused'
    | 'stale';
  environment: string;
  tenant: TenantRef;
  feature: string;
  version: string | null;
  requestKind: 'publish' | 'rollback' | null;
  request: string | null;
  decision: DecisionRow | null;
  actor: string | null;
  reason: string | null;
  at: string;
}

/** An audit event as a sentence (src/actions/console_audit.rs `AuditLine`). */
export interface AuditLine {
  sentence: string;
  link: { href: string; label: string } | null;
  actor: string;
  /** Only a reason a person wrote. */
  reason: string | null;
}
