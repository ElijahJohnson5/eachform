/**
 * Guard authoring API: types and `defineGuard`.
 *
 * The envelope and result shapes follow `docs/plans/phase0-shared-contracts.md`. They are local
 * spike types; replace them with the generated `@adaptive/protocol` types once WP-C lands.
 */

/** Verified actor, resolved by the host from its own session (never from browser input). */
export interface GuardActor {
  readonly id: string;
  readonly roles: readonly string[];
}

/** Host-verified request context. */
export interface GuardContext {
  readonly appId: string;
  readonly environment: string;
  readonly tenantId: string;
  readonly actor: GuardActor;
  readonly traceId: string;
}

/** The guest's only input: a snapshot the host builds before evaluation. */
export interface GuardEnvelope<TInput> {
  readonly protocol: 1;
  readonly hook: string;
  readonly hookVersion: string;
  readonly context: GuardContext;
  readonly input: TInput;
}

/** What a guard returns. No other fields are allowed. */
export interface GuardResult {
  readonly allowed: boolean;
  readonly reasonCode?: string;
  readonly message?: string;
}

/** A pure function from envelope to result. No I/O, clock or randomness is available. */
export type GuardFunction<TInput> = (envelope: GuardEnvelope<TInput>) => GuardResult;

/** A guard as produced by `defineGuard`. The build step wires it to the `evaluate` export. */
export interface GuardDefinition<TInput> {
  readonly kind: 'guard';
  readonly evaluate: GuardFunction<TInput>;
}

/**
 * Declares a pure guard. A guard module must export the result as `guard`:
 *
 * ```ts
 * export const guard = defineGuard<MyInput>((envelope) => ({ allowed: true }));
 * ```
 */
export function defineGuard<TInput>(evaluate: GuardFunction<TInput>): GuardDefinition<TInput> {
  return Object.freeze({ kind: 'guard', evaluate });
}
