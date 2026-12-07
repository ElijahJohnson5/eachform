/**
 * UI an installation can never show (the control plane's `unreachable_ui` warnings): a slot
 * panel, region layout, menu arrangement or page the runtime always withholds because a
 * permission it needs is not requested by the feature or not granted by the installation, or
 * because the installation does not grant a collection its records live in, or an operation on
 * it. Never a refusal: `ship` shows them before it asks, `doctor` lists them for the linked
 * environment.
 *
 * The control plane derives them from the built artifact, the active contract, the grants and
 * the collection grants (`POST …/installation-checks` before installing, `warnings` of `GET
 * …/installations` after). Answers are read defensively; a control plane without the route gives
 * none (`undefined`).
 */

import { ApiError, printable } from './errors.ts';
import type { ManagementClient } from './http.ts';

const segment = encodeURIComponent;

export interface MissingPermission {
  readonly permission: string;
  readonly cause: 'not_requested' | 'not_granted';
}

/** A collection the contribution cannot use as installed. */
export interface MissingRecords {
  readonly collection: string;
  /** `false`: the installation does not grant the collection at all. */
  readonly collectionGranted: boolean;
  /** The operations it needs that are not granted. */
  readonly operations: readonly string[];
  /** The operations granted on it now. */
  readonly granted: readonly string[];
}

/** One contribution that never shows. */
export interface UnreachableUi {
  readonly feature: string;
  readonly kind: string;
  readonly id: string;
  readonly label: string;
  readonly missing: readonly MissingPermission[];
  readonly records: readonly MissingRecords[];
  readonly message: string;
  readonly remedy: string;
}

/** What an install grants of a feature's records (`--collection`, `--operations`). */
export interface RecordGrants {
  readonly collections: readonly string[];
  readonly operations: Readonly<Record<string, readonly string[]>>;
}

/** An installed feature's warning, with its tenant. */
export interface TenantWarning extends UnreachableUi {
  readonly tenant: string;
}

function text(value: unknown, key: string): string | undefined {
  const member = typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  return typeof member === 'string' ? printable(member, 400) : undefined;
}

function missingOf(value: unknown): MissingPermission | undefined {
  const permission = text(value, 'permission');
  const cause = text(value, 'cause');
  if (permission === undefined || (cause !== 'not_requested' && cause !== 'not_granted')) {
    return undefined;
  }
  return { permission, cause };
}

const NAME = /^[a-z][a-zA-Z0-9._-]{0,127}$/;

function names(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const all = value.filter((item): item is string => typeof item === 'string' && NAME.test(item));
  return all.length === value.length ? all : undefined;
}

function recordsOf(value: unknown): MissingRecords | undefined {
  const get = (key: string): unknown =>
    typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  const collection = text(value, 'collection');
  const collectionGranted = get('collectionGranted');
  const operations = names(get('operations'));
  const granted = names(get('granted'));
  if (
    collection === undefined ||
    !NAME.test(collection) ||
    typeof collectionGranted !== 'boolean' ||
    operations === undefined ||
    granted === undefined
  ) {
    return undefined;
  }
  return { collection, collectionGranted, operations, granted };
}

function warningOf(value: unknown): UnreachableUi | undefined {
  if (text(value, 'code') !== 'unreachable_ui') return undefined;
  const [feature, kind, id, label, message, remedy] = [
    'feature',
    'kind',
    'id',
    'label',
    'message',
    'remedy',
  ].map((key) => text(value, key));
  const missing: unknown =
    typeof value === 'object' && value !== null ? Reflect.get(value, 'missing') : undefined;
  const records: unknown =
    typeof value === 'object' && value !== null ? Reflect.get(value, 'records') : undefined;
  if (
    feature === undefined ||
    kind === undefined ||
    id === undefined ||
    message === undefined ||
    remedy === undefined ||
    !Array.isArray(missing)
  ) {
    return undefined;
  }
  return {
    feature,
    kind,
    id,
    label: label ?? id,
    missing: missing.flatMap((item) => missingOf(item) ?? []),
    records: Array.isArray(records) ? records.flatMap((item) => recordsOf(item) ?? []) : [],
    message,
    remedy,
  };
}

function warningsOf(body: unknown): unknown[] {
  const warnings: unknown =
    typeof body === 'object' && body !== null ? Reflect.get(body, 'warnings') : undefined;
  return Array.isArray(warnings) ? warnings : [];
}

/** Whether the control plane answered that it has no such route (an older control plane). */
function noRoute(error: unknown): boolean {
  return error instanceof ApiError && [404, 405].includes(error.status);
}

/**
 * What installing `artifact` of `feature` with `grants` and `records` would leave unseen;
 * `undefined` when the control plane cannot say (no such route).
 */
export async function checkInstall(
  client: ManagementClient,
  app: string,
  environment: string,
  feature: string,
  artifact: string,
  grants: readonly string[],
  records: RecordGrants = { collections: [], operations: {} },
): Promise<readonly UnreachableUi[] | undefined> {
  let response;
  try {
    response = await client.request(
      'POST',
      `/apps/${segment(app)}/environments/${segment(environment)}/installation-checks`,
      {
        body: new TextEncoder().encode(
          JSON.stringify({
            feature,
            artifactDigest: artifact,
            grants: [...new Set(grants)],
            collections: [...new Set(records.collections)],
            collectionOperations: records.operations,
          }),
        ),
        expect: [200],
      },
    );
  } catch (error) {
    if (noRoute(error)) return undefined;
    throw error;
  }
  return warningsOf(response.body).flatMap((item) => warningOf(item) ?? []);
}

/** The warnings of every installation of the environment (`GET …/installations`). */
export async function installedWarnings(
  client: ManagementClient,
  app: string,
  environment: string,
): Promise<readonly TenantWarning[]> {
  const response = await client.request(
    'GET',
    `/apps/${segment(app)}/environments/${segment(environment)}/installations`,
    { expect: [200] },
  );
  return warningsOf(response.body).flatMap((item) => {
    const warning = warningOf(item);
    const tenant = text(item, 'tenant');
    return warning === undefined || tenant === undefined ? [] : [{ ...warning, tenant }];
  });
}

/**
 * The operations to grant on each collection the warnings name: what is granted now and what
 * every warning lacks, in the protocol's order (`--operations` sets a collection's operations
 * exactly, so the flag must carry them all).
 */
export function recordOperations(
  warnings: readonly UnreachableUi[],
): ReadonlyMap<string, readonly string[]> {
  const all = new Map<string, Set<string>>();
  for (const records of warnings.flatMap((warning) => warning.records)) {
    const set = all.get(records.collection) ?? new Set<string>();
    for (const operation of [...records.granted, ...records.operations]) set.add(operation);
    all.set(records.collection, set);
  }
  return new Map(
    [...all].map(([collection, set]) => [
      collection,
      OPERATION_ORDER.filter((operation) => set.has(operation)),
    ]),
  );
}

const OPERATION_ORDER = ['read', 'list', 'create', 'update', 'transition'];

/**
 * The `ship` flags that would fix `warning`, when granting is all it needs (every missing
 * permission is requested by the feature): `--grant` per permission, `--collection` per
 * collection not granted, `--operations` with every operation the collection should then have
 * (`operations`, from {@link recordOperations} over all the warnings shown together).
 */
export function grantFlags(
  warning: UnreachableUi,
  operations: ReadonlyMap<string, readonly string[]> = recordOperations([warning]),
): string | undefined {
  if (warning.missing.length === 0 && warning.records.length === 0) return undefined;
  if (warning.missing.some((missing) => missing.cause !== 'not_granted')) return undefined;
  const flags = warning.missing.map((missing) => `--grant ${missing.permission}`);
  for (const records of warning.records) {
    if (!records.collectionGranted) flags.push(`--collection ${records.collection}`);
    const all = operations.get(records.collection) ?? [];
    if (records.operations.length > 0 && all.length > 0) {
      flags.push(`--operations ${records.collection}=${all.join(',')}`);
    }
  }
  return flags.join(' ');
}

/** Two lines per warning for a summary: what never shows and why, then what to do. */
export function warningLines(
  warnings: readonly UnreachableUi[],
  indent: string,
  withFlags = false,
): string[] {
  const operations = recordOperations(warnings);
  return warnings.flatMap((warning) => {
    const flags = withFlags ? grantFlags(warning, operations) : undefined;
    return [
      `${indent}! ${warning.message}`,
      `${indent}  fix: ${warning.remedy}${flags === undefined ? '' : ` (${flags})`}`,
    ];
  });
}
