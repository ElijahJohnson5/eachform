// Semantic checks of `publish-policy` (ADR-0027), mirrored in crates/protocol/src/publish_policy.

import { isObject } from './semantic-json.ts';

/** Which fact kinds carry each matcher field. */
const MATCHER_FIELDS: readonly (readonly [string, readonly string[]])[] = [
  ['withinSurface', ['audience.initial', 'audience.widened', 'audience.narrowed']],
  ['surface', ['page.added', 'audience.initial', 'audience.widened', 'audience.narrowed']],
  ['action', ['action.use']],
  ['resource', ['resource.read']],
  ['hook', ['guard.added', 'guard.changed', 'guard.removed']],
  ['reason', ['unclassified']],
];

/**
 * Checks a schema-valid `publish-policy`: rule ids are unique, and a matcher field only appears
 * on rules whose every fact kind carries it.
 */
export function checkPublishPolicy(value: unknown): void {
  const rules = isObject(value) && Array.isArray(value['rules']) ? value['rules'] : [];
  const ids = new Set<string>();
  for (const rule of rules) {
    if (!isObject(rule)) continue;
    const id = typeof rule['id'] === 'string' ? rule['id'] : '';
    if (ids.has(id)) throw new Error(`rule id \`${id}\` appears more than once`);
    ids.add(id);
    const when = isObject(rule['when']) ? rule['when'] : {};
    const fact = when['fact'];
    const kinds: unknown[] = typeof fact === 'string' ? [fact] : Array.isArray(fact) ? fact : [];
    for (const [field, carriers] of MATCHER_FIELDS) {
      if (!Object.hasOwn(when, field)) continue;
      const stray = kinds.find((kind) => typeof kind !== 'string' || !carriers.includes(kind));
      if (stray !== undefined) {
        const kind = typeof stray === 'string' ? stray : JSON.stringify(stray);
        throw new Error(`rule \`${id}\`: \`${field}\` never matches a \`${kind}\` fact`);
      }
    }
  }
}
