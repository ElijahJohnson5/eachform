/**
 * The control-plane APIs the CLI resolves its targets from (E7-d): the apps and environments a
 * token can see (and, for owners with `apps:write`, create), an environment's builds, and its
 * tenant mappings. Answers are read defensively: anything malformed is a TransportError-like
 * CliError, never a crash, and strings are cleaned before they are printed.
 */

import { CliError, printable } from './errors.ts';
import type { ManagementClient } from './http.ts';

const segment = encodeURIComponent;

/** One environment of an app. */
export interface EnvironmentRef {
  readonly id: string;
  readonly name: string;
  readonly isTest: boolean;
}

/** One app and its environments. */
export interface AppRef {
  readonly slug: string;
  readonly name: string;
  readonly environments: readonly EnvironmentRef[];
}

/** `GET /apps`: the token's organization, role, whether it may create, and the apps. */
export interface Directory {
  readonly organization: string;
  readonly role: string;
  readonly canCreate: boolean;
  readonly apps: readonly AppRef[];
}

/** One build of an environment's list. */
export interface BuildSummary {
  readonly id: string;
  readonly feature: string | undefined;
  readonly revision: number | undefined;
  readonly state: string;
  readonly artifactDigest: string | undefined;
  readonly version: string | undefined;
  readonly createdAt: string | undefined;
}

/** One tenant mapped into an environment. */
export interface TenantRef {
  readonly externalId: string;
  readonly name: string | undefined;
  readonly studioEnabled: boolean;
}

const get = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
const text = (value: unknown, max = 200): string | undefined =>
  typeof value === 'string' ? printable(value, max) : undefined;
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

function malformed(what: string, traceId: string): never {
  throw new CliError(`the control plane answered ${what} in an unexpected form`, { traceId });
}

function environmentOf(value: unknown): EnvironmentRef | undefined {
  const id = text(get(value, 'id'), 64);
  const name = text(get(value, 'name'), 64);
  if (id === undefined || name === undefined) return undefined;
  return { id, name, isTest: get(value, 'isTest') === true };
}

function appOf(value: unknown): AppRef | undefined {
  const slug = text(get(value, 'slug'), 64);
  if (slug === undefined) return undefined;
  return {
    slug,
    name: text(get(value, 'name')) ?? slug,
    environments: list(get(value, 'environments')).flatMap((env) => environmentOf(env) ?? []),
  };
}

/** The apps and environments the token can see. */
export async function directory(client: ManagementClient): Promise<Directory> {
  const response = await client.request('GET', '/apps', { expect: [200] });
  const apps = get(response.body, 'apps');
  if (!Array.isArray(apps)) malformed('the app list', response.traceId);
  return {
    organization: text(get(get(response.body, 'organization'), 'slug'), 64) ?? '?',
    role: text(get(response.body, 'role'), 32) ?? '?',
    canCreate: get(response.body, 'canCreate') === true,
    apps: apps.flatMap((app) => appOf(app) ?? []),
  };
}

/** Creates an app (owners with `apps:write`). */
export async function createApp(client: ManagementClient, slug: string): Promise<AppRef> {
  const response = await client.request('POST', '/apps', {
    body: new TextEncoder().encode(JSON.stringify({ slug, name: slug })),
    expect: [201],
  });
  return appOf(response.body) ?? malformed('the new app', response.traceId);
}

/** Creates a test environment of `app` (owners with `apps:write`). */
export async function createEnvironment(
  client: ManagementClient,
  app: string,
  name: string,
): Promise<EnvironmentRef> {
  const response = await client.request('POST', `/apps/${segment(app)}/environments`, {
    body: new TextEncoder().encode(JSON.stringify({ name, isTest: true })),
    expect: [201],
  });
  return environmentOf(response.body) ?? malformed('the new environment', response.traceId);
}

function buildOf(value: unknown): BuildSummary | undefined {
  const id = text(get(value, 'id'), 64);
  const state = text(get(value, 'state'), 32);
  if (id === undefined || state === undefined) return undefined;
  const revision = get(value, 'revision');
  return {
    id,
    state,
    feature: text(get(value, 'feature'), 64),
    revision: typeof revision === 'number' ? revision : undefined,
    artifactDigest: text(get(value, 'artifactDigest'), 80),
    version: text(get(value, 'version'), 64),
    createdAt: text(get(value, 'createdAt'), 64),
  };
}

/** An environment's builds, newest first (one page of at most `limit`). */
export async function listBuilds(
  client: ManagementClient,
  app: string,
  environment: string,
  filter: { readonly feature?: string; readonly status?: string; readonly limit?: number } = {},
): Promise<readonly BuildSummary[]> {
  const query = new URLSearchParams();
  if (filter.feature !== undefined) query.set('feature', filter.feature);
  if (filter.status !== undefined) query.set('status', filter.status);
  if (filter.limit !== undefined) query.set('limit', String(filter.limit));
  const response = await client.request(
    'GET',
    `/apps/${segment(app)}/environments/${segment(environment)}/builds?${query.toString()}`,
    { expect: [200] },
  );
  const data = get(response.body, 'data');
  if (!Array.isArray(data)) malformed('the build list', response.traceId);
  return data.flatMap((build) => buildOf(build) ?? []);
}

/** The newest build of `feature` in the environment, in `status` when given. */
export async function latestBuild(
  client: ManagementClient,
  app: string,
  environment: string,
  feature: string,
  status?: string,
): Promise<BuildSummary | undefined> {
  const [build] = await listBuilds(client, app, environment, {
    feature,
    ...(status === undefined ? {} : { status }),
    limit: 1,
  });
  return build;
}

function tenantOf(value: unknown): TenantRef | undefined {
  const externalId = text(get(value, 'externalId'), 128);
  if (externalId === undefined) return undefined;
  return {
    externalId,
    name: text(get(value, 'name')),
    studioEnabled: get(value, 'studioEnabled') === true,
  };
}

/** The tenants mapped into the environment. */
export async function listTenants(
  client: ManagementClient,
  app: string,
  environment: string,
): Promise<readonly TenantRef[]> {
  const response = await client.request(
    'GET',
    `/apps/${segment(app)}/environments/${segment(environment)}/tenants`,
    { expect: [200] },
  );
  const tenants = get(response.body, 'tenants');
  if (!Array.isArray(tenants)) malformed('the tenant list', response.traceId);
  return tenants.flatMap((tenant) => tenantOf(tenant) ?? []);
}

/** Maps `tenant` into a test environment (idempotent); `studio` also opts it in (owners). */
export async function mapTenant(
  client: ManagementClient,
  app: string,
  environment: string,
  tenant: string,
  options: { readonly studio?: boolean } = {},
): Promise<{ readonly tenant: TenantRef; readonly created: boolean }> {
  const response = await client.request(
    'PUT',
    `/apps/${segment(app)}/environments/${segment(environment)}/tenants/${segment(tenant)}`,
    {
      body: new TextEncoder().encode(
        JSON.stringify(options.studio === undefined ? {} : { studio: options.studio }),
      ),
      expect: [200, 201],
    },
  );
  const mapped = tenantOf(response.body) ?? malformed('the tenant mapping', response.traceId);
  return { tenant: mapped, created: response.status === 201 };
}
