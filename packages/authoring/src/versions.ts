/**
 * Versions of a saved draft (ADR-0029: operations never raise versions; the engine does when it
 * saves). Against the published revision, every collection whose definition changed gets the next
 * version, and a draft that differs from the published revision gets a higher feature version
 * (the next minor), so a build of it is a new revision the storage check accepts. A draft of a
 * feature never published keeps its versions. Pure.
 */

import { canonicalize } from '@eachform/protocol';
import type { FeaturePlan, PlanCollection } from '@eachform/protocol';

import { normalizePlan } from './ops/normalize.ts';
import { lowerCollection } from './plan/lower.ts';

function shape(collection: PlanCollection): string {
  const { version: _version, ...rest } = lowerCollection(collection);
  return canonicalize(rest);
}

function parts(version: string): [number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version
    .split(/[-+]/, 1)[0]!
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
  return [major, minor, patch];
}

/** Whether semver `a` is greater than `b` (release parts only). */
function greater(a: string, b: string): boolean {
  const [x, y] = [parts(a), parts(b)];
  for (let index = 0; index < 3; index += 1) {
    if (x[index]! !== y[index]!) return x[index]! > y[index]!;
  }
  return false;
}

function unversioned(value: FeaturePlan): string {
  const normal = normalizePlan(value);
  return canonicalize({ ...normal, feature: { ...normal.feature, version: '' } });
}

/** `plan` with versions raised where it changed against `published`. */
export function withVersions(plan: FeaturePlan, published: FeaturePlan | null): FeaturePlan {
  if (published === null) return plan;
  const next = structuredClone(plan);
  for (const [name, collection] of Object.entries(next.collections ?? {})) {
    const before = published.collections?.[name];
    if (!collection || !before || shape(before) === shape(collection)) continue;
    const floor = (before.version ?? 1) + 1;
    if ((collection.version ?? 1) < floor) collection.version = floor;
  }
  const same = unversioned(next) === unversioned(published);
  if (!same && !greater(next.feature.version, published.feature.version)) {
    const [major, minor] = parts(published.feature.version);
    next.feature.version = `${major}.${minor + 1}.0`;
  }
  return next;
}
