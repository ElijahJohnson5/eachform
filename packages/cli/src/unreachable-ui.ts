/**
 * UI an installation can never show (the control plane's `unreachable_ui` warnings): a slot
 * panel, region layout, menu arrangement or page the runtime always withholds because a
 * permission it needs is not requested by the feature or not granted by the installation. Never a
 * refusal: `ship` shows them before it asks, `doctor` lists them for the linked environment.
 *
 * The control plane derives them from the built artifact, the active contract and the grants
 * (`POST …/installation-checks` before installing, `warnings` of `GET …/installations` after).
 * Answers are read defensively; a control plane without the route gives none (`undefined`).
 */

import { ApiError, printable } from './errors.ts';
import type { ManagementClient } from './http.ts';

const segment = encodeURIComponent;

export interface MissingPermission {
  readonly permission: string;
  readonly cause: 'not_requested' | 'not_granted';
}

/** One contribution that never shows. */
export interface UnreachableUi {
  readonly feature: string;
  readonly kind: string;
  readonly id: string;
  readonly label: string;
  readonly missing: readonly MissingPermission[];
  readonly message: string;
  readonly remedy: string;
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
 * What installing `artifact` of `feature` with `grants` would leave unseen; `undefined` when the
 * control plane cannot say (no such route).
 */
export async function checkInstall(
  client: ManagementClient,
  app: string,
  environment: string,
  feature: string,
  artifact: string,
  grants: readonly string[],
): Promise<readonly UnreachableUi[] | undefined> {
  let response;
  try {
    response = await client.request(
      'POST',
      `/apps/${segment(app)}/environments/${segment(environment)}/installation-checks`,
      {
        body: new TextEncoder().encode(
          JSON.stringify({ feature, artifactDigest: artifact, grants: [...new Set(grants)] }),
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
 * The `--grant` flags that would fix `warning`, when granting is all it needs (every missing
 * permission is requested by the feature).
 */
export function grantFlags(warning: UnreachableUi): string | undefined {
  if (warning.missing.length === 0) return undefined;
  if (warning.missing.some((missing) => missing.cause !== 'not_granted')) return undefined;
  return warning.missing.map((missing) => `--grant ${missing.permission}`).join(' ');
}

/** Two lines per warning for a summary: what never shows and why, then what to do. */
export function warningLines(
  warnings: readonly UnreachableUi[],
  indent: string,
  withFlags = false,
): string[] {
  return warnings.flatMap((warning) => {
    const flags = withFlags ? grantFlags(warning) : undefined;
    return [
      `${indent}! ${warning.message}`,
      `${indent}  fix: ${warning.remedy}${flags === undefined ? '' : ` (${flags})`}`,
    ];
  });
}
