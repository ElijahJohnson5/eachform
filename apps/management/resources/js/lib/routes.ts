/** URLs of the management UI (src/routes/web.rs). Path segments are encoded. */

const e = encodeURIComponent;

export const routes = {
  dashboard: (): string => '/dashboard',
  org: (org: string): string => `/orgs/${e(org)}`,
  applications: (org: string): string => `/orgs/${e(org)}/applications`,
  members: (org: string): string => `/orgs/${e(org)}/members`,
  member: (org: string, membership: number): string => `/orgs/${e(org)}/members/${membership}`,
  invitation: (org: string, id: string): string => `/orgs/${e(org)}/invitations/${e(id)}`,
  tokens: (org: string): string => `/orgs/${e(org)}/tokens`,
  credential: (org: string, id: string): string => `/orgs/${e(org)}/credentials/${e(id)}`,
  audit: (org: string): string => `/orgs/${e(org)}/audit`,
  app: (org: string, app: string): string => `/orgs/${e(org)}/apps/${e(app)}`,
  reviews: (org: string, app: string): string => `${routes.app(org, app)}/reviews`,
  review: (org: string, app: string, env: string, id: string): string =>
    `${routes.environment(org, app, env)}/reviews/${e(id)}`,
  reviewApproval: (org: string, app: string, env: string, id: string): string =>
    `${routes.review(org, app, env, id)}/approval`,
  reviewRefusal: (org: string, app: string, env: string, id: string): string =>
    `${routes.review(org, app, env, id)}/refusal`,
  decision: (org: string, app: string, env: string, id: string): string =>
    `${routes.environment(org, app, env)}/decisions/${e(id)}`,
  policy: (org: string, app: string, env: string): string =>
    `${routes.environment(org, app, env)}/policy`,
  policySimulation: (org: string, app: string, env: string): string =>
    `${routes.policy(org, app, env)}/simulation`,
  features: (org: string, app: string): string => `${routes.app(org, app)}/features`,
  activity: (org: string, app: string): string => `${routes.app(org, app)}/activity`,
  environments: (org: string, app: string): string => `${routes.app(org, app)}/environments`,
  environment: (org: string, app: string, env: string): string =>
    `${routes.app(org, app)}/environments/${e(env)}`,
  lease: (org: string, app: string, env: string): string =>
    `${routes.environment(org, app, env)}/lease`,
  tenants: (org: string, app: string, env: string): string =>
    `${routes.environment(org, app, env)}/tenants`,
  tenantName: (org: string, app: string, env: string, tenant: string): string =>
    `${routes.tenants(org, app, env)}/${e(tenant)}/name`,
  studioEligibility: (org: string, app: string, env: string): string =>
    `${routes.tenants(org, app, env)}/studio-eligibility`,
  runtimeCredentials: (org: string, app: string, env: string): string =>
    `${routes.environment(org, app, env)}/credentials`,
  guide: (org: string, app: string, env: string): string =>
    `${routes.environment(org, app, env)}/guide`,
  contracts: (org: string, app: string, env: string): string =>
    `${routes.environment(org, app, env)}/contracts`,
  contract: (org: string, app: string, env: string, digest: string): string =>
    `${routes.contracts(org, app, env)}/${e(digest)}`,
  activation: (org: string, app: string, env: string, digest: string): string =>
    `${routes.contract(org, app, env, digest)}/activation`,
  fixtureChecks: (org: string, app: string, env: string): string =>
    `${routes.environment(org, app, env)}/fixture-checks`,
  installations: (org: string, app: string, env: string): string =>
    `${routes.environment(org, app, env)}/installations`,
  installation: (org: string, app: string, env: string, tenant: string, feature: string): string =>
    `${routes.installations(org, app, env)}/${e(tenant)}/${e(feature)}`,
  feature: (org: string, app: string, feature: string): string =>
    `${routes.app(org, app)}/features/${e(feature)}`,
  drafts: (org: string, app: string, feature: string): string =>
    `${routes.feature(org, app, feature)}/drafts`,
  draft: (org: string, app: string, feature: string, revision: number): string =>
    `${routes.drafts(org, app, feature)}/${revision}`,
  diff: (org: string, app: string, feature: string, revision: number, against?: number): string =>
    `${routes.draft(org, app, feature, revision)}/diff${against === undefined ? '' : `?against=${against}`}`,
  draftPreview: (
    org: string,
    app: string,
    feature: string,
    revision: number,
    env?: string,
  ): string =>
    `${routes.draft(org, app, feature, revision)}/preview${env === undefined ? '' : `?environment=${e(env)}`}`,
  draftBuilds: (org: string, app: string, feature: string, revision: number): string =>
    `${routes.draft(org, app, feature, revision)}/builds`,
  build: (org: string, app: string, id: string): string =>
    `${routes.app(org, app)}/builds/${e(id)}`,
  approval: (org: string, app: string, id: string): string =>
    `${routes.build(org, app, id)}/approval`,
  artifactPreview: (org: string, app: string, digest: string, env?: string): string =>
    `${routes.app(org, app)}/artifacts/${e(digest)}/preview${env === undefined ? '' : `?environment=${e(env)}`}`,
};
