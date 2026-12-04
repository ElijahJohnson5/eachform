/**
 * Action effects in the Capability Catalog (ADR-0018): what an action changes in the host, from
 * the provider (`catalog.effect.description`), with the two properties the SDK itself guarantees
 * for every action: it runs at most once per idempotency key (`idempotency: 'key'`) and commits
 * on its own, never in one transaction with a feature record or another action
 * (`transactional: false`). An action is authorable (usable as a step of a plan's action
 * sequence) only with an effect.
 */

import type { ActionEffect } from '@eachform/protocol';

import type { CatalogOptions } from './registry.ts';

/** The provider's `catalog.effect` option, checked at registration. */
export function checkEffectOption(
  options: CatalogOptions,
  fail: (what: string) => never,
): CatalogOptions['effect'] {
  const effect: unknown = options.effect;
  if (effect === undefined) return undefined;
  const description: unknown =
    typeof effect === 'object' && effect !== null ? Reflect.get(effect, 'description') : undefined;
  if (
    typeof description !== 'string' ||
    description.length < 1 ||
    description.length > 2000 ||
    typeof effect !== 'object' ||
    effect === null ||
    Object.keys(effect).some((key) => key !== 'description')
  ) {
    fail('effect must be { description } with a description of 1 to 2000 characters');
  }
  return Object.freeze({ description });
}

/** The catalog `effect` of an action registered with `catalog.effect`. */
export function catalogEffect(options: CatalogOptions | undefined): ActionEffect | undefined {
  const description = options?.effect?.description;
  return description === undefined
    ? undefined
    : { description, idempotency: 'key', transactional: false };
}
