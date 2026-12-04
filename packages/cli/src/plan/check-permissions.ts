/**
 * The plan checker's permissions (ADR-0015): the plan requests exactly the permissions its
 * capabilities need, and every one is declared by the contract. Runs after the pages, which
 * record what is needed (`CheckContext.need`).
 */

import type { CheckContext } from './check-support.ts';
import { list } from './check-support.ts';

/** Requested permissions against the contract and against what the plan needs. */
export function checkPermissions(ctx: CheckContext): void {
  const { plan, contract, needed, report } = ctx;
  const requested = new Set(plan.permissions);
  for (const [index, permission] of plan.permissions.entries()) {
    if (!Object.hasOwn(contract.permissions, permission)) {
      report(
        'plan.permission.unknown',
        `/permissions/${index}`,
        `permission \`${permission}\` is not declared by the contract`,
        `Request only contract permissions: ${list(Object.keys(contract.permissions).toSorted())}.`,
      );
    } else if (!needed.has(permission)) {
      report(
        'plan.permission.unused',
        `/permissions/${index}`,
        `permission \`${permission}\` is requested but nothing in the plan needs it`,
        'Remove it: a feature requests only what it uses.',
        'warning',
      );
    }
  }
  for (const [permission, usedAt] of [...needed].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    if (!requested.has(permission)) {
      report(
        'plan.permission.missing',
        usedAt,
        `this capability needs permission \`${permission}\`, which the plan does not request`,
        `Add "${permission}" to permissions (an installer then decides whether to grant it).`,
      );
    }
  }
}
