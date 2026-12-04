/**
 * Guest-side entry for `@eachform/guest`. The guard bundler maps `@eachform/guest` here, so a
 * guard bundle contains only this package's own files and never resolves anything from
 * `node_modules`.
 */
export {
  defineGuard,
  type GuardActor,
  type GuardContext,
  type GuardDefinition,
  type GuardEnvelope,
  type GuardFunction,
  type GuardResult,
} from './guard.ts';
export {
  isGuardResult,
  MAX_ENVELOPE_BYTES,
  MAX_MESSAGE_CODE_POINTS,
  MAX_RESULT_BYTES,
  MESSAGE_PATTERN,
  REASON_CODE_PATTERN,
  serializeGuardResult,
  utf8ByteLength,
} from './result.ts';
export {
  defineRuleGuard,
  denyMessage,
  evaluateRules,
  type GuardRules,
  holds,
  lookup,
  MAX_CONDITION_DEPTH,
  MAX_RULES,
} from './rule.ts';
