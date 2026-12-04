/** Test guest: always denies with a fixed reason. Used for multi-guard ordering tests. */
import { defineGuard, type GuardDefinition } from '@eachform/guest';

export const guard: GuardDefinition<unknown> = defineGuard(() => ({
  allowed: false,
  reasonCode: 'test.always_deny',
  message: 'this guard always denies',
}));
