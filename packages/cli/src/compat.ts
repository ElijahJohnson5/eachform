/**
 * `eachform check --candidate`: a local, conservative classification of a contract change, until
 * the control plane's compatibility check (Phase 4 P4-C/P4-G) lands. The baseline is the
 * committed contract export, the candidate what the server module registers now. Per primitive
 * (permission, slot, resource, action, hook, page surface, component), with the schemas it names
 * inlined:
 *
 * - added, or only descriptions changed: compatible;
 * - removed, or changed under the same version: incompatible (a feature built against it may
 *   break, and nothing tells them apart);
 * - changed with a new version: unknown (whether it breaks depends on what installed features use,
 *   which only the control plane knows).
 */

import { digestJson } from '@eachform/protocol';

const SECTIONS = [
  'permissions',
  'slots',
  'resources',
  'actions',
  'hooks',
  'pageSurfaces',
  'components',
] as const;

export type Verdict = 'compatible' | 'incompatible' | 'unknown';

export interface CompatIssue {
  readonly verdict: Verdict;
  readonly section: string;
  readonly name: string;
  readonly detail: string;
}

export interface CompatReport {
  readonly verdict: Verdict;
  readonly issues: readonly CompatIssue[];
  /** `section name` of primitives the candidate adds. */
  readonly added: readonly string[];
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

/** An entry with the schemas it names (string members that are schema ids) inlined. */
function expanded(entry: unknown, schemas: Record<string, unknown>, keep: boolean): unknown {
  const inline = (value: unknown): unknown => {
    if (typeof value === 'string' && Object.hasOwn(schemas, value)) return schemas[value];
    if (Array.isArray(value)) return value.map(inline);
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => keep || key !== 'description')
          .map(([key, inner]) => [key, inline(inner)]),
      );
    }
    return value;
  };
  return inline(entry);
}

function versionOf(entry: unknown): string | undefined {
  const version = record(entry)['version'];
  return typeof version === 'string' ? version : undefined;
}

/** Classifies `candidate` against `baseline` (both `contract-bundle` documents). */
export function compareContracts(baseline: unknown, candidate: unknown): CompatReport {
  const base = record(baseline);
  const next = record(candidate);
  const baseSchemas = record(base['schemas']);
  const nextSchemas = record(next['schemas']);
  const issues: CompatIssue[] = [];
  const added: string[] = [];
  for (const section of SECTIONS) {
    const before = record(base[section]);
    const after = record(next[section]);
    for (const name of Object.keys(after)) {
      if (!Object.hasOwn(before, name)) added.push(`${section} ${name}`);
    }
    for (const [name, entry] of Object.entries(before)) {
      if (!Object.hasOwn(after, name)) {
        issues.push({ verdict: 'incompatible', section, name, detail: 'removed' });
        continue;
      }
      const now = after[name];
      if (
        digestJson(expanded(entry, baseSchemas, true)) ===
        digestJson(expanded(now, nextSchemas, true))
      ) {
        continue;
      }
      if (
        digestJson(expanded(entry, baseSchemas, false)) ===
        digestJson(expanded(now, nextSchemas, false))
      ) {
        issues.push({ verdict: 'compatible', section, name, detail: 'description changed' });
        continue;
      }
      const [from, to] = [versionOf(entry), versionOf(now)];
      issues.push(
        from === to
          ? {
              verdict: 'incompatible',
              section,
              name,
              detail: `changed without a new version (still ${from ?? 'unversioned'})`,
            }
          : { verdict: 'unknown', section, name, detail: `changed from ${from} to ${to}` },
      );
    }
  }
  const verdict: Verdict = issues.some((issue) => issue.verdict === 'incompatible')
    ? 'incompatible'
    : issues.some((issue) => issue.verdict === 'unknown')
      ? 'unknown'
      : 'compatible';
  return { verdict, issues, added };
}
