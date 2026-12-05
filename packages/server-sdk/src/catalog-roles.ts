/**
 * Declared roles in the Capability Catalog (ADR-0023): the actor roles a host chose to describe
 * for feature authoring (the vocabulary of page audiences) and, per capability, the roles the host
 * declares may use it. Both are descriptive: they let an author (or an authoring model) say who a
 * page is for and let the plan checker warn when the host's own rule would exclude them, but they
 * never grant anything. The host's own rules still decide every request.
 */

import type { CatalogDiagnostic } from '@eachform/protocol';

import { EachformConfigError } from './errors.ts';

/** Role names as the protocol's `roleName` (what a verified session asserts). */
const ROLE_NAME = /^[a-z][a-z0-9_.:-]*$/;
const MAX_ROLES = 32;
const MAX_LIST = 16;
const MAX_DESCRIPTION = 2000;

export type DeclaredRoles = ReadonlyMap<string, { readonly description: string }>;

/**
 * The server's `roles` option, checked at startup: role names, a description each, at most 32.
 *
 * @throws {EachformConfigError} on a malformed option
 */
export function checkDeclaredRoles(
  roles: Readonly<Record<string, { readonly description: string }>> | undefined,
): Map<string, { readonly description: string }> {
  const checked = new Map<string, { readonly description: string }>();
  if (roles === undefined) return checked;
  if (typeof roles !== 'object' || roles === null || Array.isArray(roles)) {
    throw new EachformConfigError(
      'createEachformServer: roles must be { <role>: { description } }',
    );
  }
  const entries = Object.entries(roles);
  if (entries.length > MAX_ROLES) {
    throw new EachformConfigError(`createEachformServer: at most ${MAX_ROLES} roles`);
  }
  for (const [name, role] of entries) {
    const description: unknown =
      typeof role === 'object' && role !== null ? role.description : undefined;
    if (
      name.length > 64 ||
      !ROLE_NAME.test(name) ||
      typeof description !== 'string' ||
      description.length < 1 ||
      description.length > MAX_DESCRIPTION
    ) {
      throw new EachformConfigError(
        `createEachformServer: roles.${name} must be a role name with a description of 1 to ${MAX_DESCRIPTION} characters`,
      );
    }
    checked.set(name, Object.freeze({ description }));
  }
  return checked;
}

/**
 * A registration's `catalog.roles`, checked at registration (shape only; whether each is a
 * declared role is reported by the catalog export).
 *
 * @returns a frozen copy
 */
export function checkRoleList(roles: unknown, fail: (what: string) => never): readonly string[] {
  if (
    !Array.isArray(roles) ||
    roles.length < 1 ||
    roles.length > MAX_LIST ||
    new Set(roles).size !== roles.length ||
    !roles.every((role) => typeof role === 'string' && role.length <= 64 && ROLE_NAME.test(role))
  ) {
    fail(`roles must be 1 to ${MAX_LIST} distinct role names`);
  }
  return Object.freeze([...(roles as readonly string[])]);
}

/** The catalog's top-level `roles`, in role-name order, or `undefined` when none are declared. */
export function catalogRoles(
  declared: DeclaredRoles | undefined,
): Record<string, { description: string }> | undefined {
  if (declared === undefined || declared.size === 0) return undefined;
  const names = [...declared.keys()].toSorted();
  return Object.fromEntries(
    names.map((name) => [name, { description: declared.get(name)?.description ?? '' }]),
  );
}

/**
 * A capability's declared roles for the catalog: kept only when every role is declared (when the
 * host declares a vocabulary at all); otherwise left out with a diagnostic and its fix.
 */
export function capabilityRoles(
  id: string,
  roles: readonly string[] | undefined,
  declared: DeclaredRoles | undefined,
  diagnostics: CatalogDiagnostic[],
): [string, ...string[]] | undefined {
  const [first, ...rest] = roles ?? [];
  if (first === undefined) return undefined;
  const unknown = undeclared([first, ...rest], declared);
  if (unknown.length > 0) {
    diagnostics.push({
      code: 'catalog.role_undeclared',
      severity: 'warning',
      capability: id,
      message: `declared roles of ${id} are left out: ${unknown.join(', ')} not in the server's roles`,
      fix: `Add ${unknown.join(', ')} to the roles option of createEachformServer, or remove them from catalog.roles.`,
    });
    return undefined;
  }
  return [first, ...rest];
}

/** Roles of `roles` the host did not declare (none when it declares no vocabulary). */
export function undeclared(
  roles: readonly string[],
  declared: DeclaredRoles | undefined,
): string[] {
  if (declared === undefined || declared.size === 0) return [];
  return roles.filter((role) => !declared.has(role));
}
