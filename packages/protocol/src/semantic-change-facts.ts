// Semantic checks of `change-facts` (ADR-0027), mirrored in crates/protocol/src/change_facts.

import { isObject } from './semantic-json.ts';

/**
 * Checks a schema-valid `change-facts`: exactly one `limits` fact, and a `feature.added` fact
 * exactly when `installed` is null (at most one).
 */
export function checkChangeFacts(value: unknown): void {
  const facts = isObject(value) && Array.isArray(value['facts']) ? value['facts'] : [];
  const count = (kind: string): number =>
    facts.filter((fact) => isObject(fact) && fact['fact'] === kind).length;
  if (count('limits') !== 1) throw new Error('facts must have exactly one `limits` fact');
  const firstPublish = isObject(value) && value['installed'] === null;
  if (count('feature.added') > 0 !== firstPublish) {
    throw new Error('a `feature.added` fact appears exactly when `installed` is null');
  }
  if (count('feature.added') > 1) throw new Error('at most one `feature.added` fact');
}
