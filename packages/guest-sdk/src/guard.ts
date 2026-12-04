/**
 * Guard authoring API: types and `defineGuard`.
 *
 * The envelope and result shapes are the protocol's (`protocol/schemas/guard-envelope.schema.json`
 * and `guard-result.schema.json`), imported from `@eachform/protocol` **as types only**. Guards are
 * bundled into the WASM guest, which must not contain the protocol package's runtime code (Ajv,
 * hashing); type-only imports are erased before bundling.
 */
import type {
  Actor,
  GuardEnvelope as ProtocolGuardEnvelope,
  GuardResult as ProtocolGuardResult,
  HostContext,
} from '@eachform/protocol';

/** Verified actor, resolved by the host from its own session (never from browser input). */
export type GuardActor = Readonly<Omit<Actor, 'roles'>> & {
  readonly roles: readonly Actor['roles'][number][];
};

/** Host-verified request context. */
export type GuardContext = Readonly<Omit<HostContext, 'actor'>> & {
  readonly actor: GuardActor;
};

/**
 * The guest's only input: a snapshot the host builds before evaluation, validated by the host
 * and re-serialized in canonical form. `TInput` is the hook's input shape (the protocol types it
 * as an open object; the hook's input schema in the host contract defines it).
 */
export type GuardEnvelope<TInput> = Readonly<Omit<ProtocolGuardEnvelope, 'context' | 'input'>> & {
  readonly context: GuardContext;
  readonly input: TInput;
};

/** What a guard returns. No other fields are allowed. */
export type GuardResult = Readonly<ProtocolGuardResult>;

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
