/**
 * A registration's `catalog` option (ADR-0015), checked at registration: shape and bounds only;
 * the text itself is checked by the catalog schema at export.
 */

import { checkEffectOption } from './catalog-effect.ts';
import { checkRoleList } from './catalog-roles.ts';
import { EachformConfigError } from './errors.ts';
import type { CatalogOptions } from './registry.ts';

/**
 * Validates a registration's `catalog` option (shape and bounds; the text itself is checked by
 * the catalog schema at export). Returns a frozen copy.
 *
 * @throws {EachformConfigError} with `label`
 */
export function checkCatalogOptions(
  label: string,
  options: CatalogOptions | undefined,
): CatalogOptions | undefined {
  if (options === undefined) return undefined;
  const fail = (what: string): never => {
    throw new EachformConfigError(`${label}: catalog.${what}`);
  };
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    fail('must be { authorable?, meaning?, relationships?, effect?, roles? }');
  }
  if (options.authorable !== undefined && typeof options.authorable !== 'boolean') {
    fail('authorable must be a boolean');
  }
  if (
    options.meaning !== undefined &&
    (typeof options.meaning !== 'string' ||
      options.meaning.length < 1 ||
      options.meaning.length > 2000)
  ) {
    fail('meaning must be a string of 1 to 2000 characters');
  }
  const relationships = options.relationships ?? [];
  if (!Array.isArray(relationships) || relationships.length > 16) {
    fail('relationships must be an array of at most 16 relationships');
  }
  const effect = checkEffectOption(options, fail);
  const roles = options.roles === undefined ? undefined : checkRoleList(options.roles, fail);
  return Object.freeze({
    ...(effect === undefined ? {} : { effect }),
    ...(options.authorable === undefined ? {} : { authorable: options.authorable }),
    ...(options.meaning === undefined ? {} : { meaning: options.meaning }),
    ...(options.relationships === undefined
      ? {}
      : { relationships: Object.freeze(relationships.map((r) => Object.freeze({ ...r }))) }),
    ...(roles === undefined ? {} : { roles }),
  });
}
