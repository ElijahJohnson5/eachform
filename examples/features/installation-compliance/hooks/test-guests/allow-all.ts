/** Test guest: always allows. Used for multi-guard ordering tests. */
import { defineGuard, type GuardDefinition } from '@eachform/guest';

export const guard: GuardDefinition<unknown> = defineGuard(() => ({ allowed: true }));
