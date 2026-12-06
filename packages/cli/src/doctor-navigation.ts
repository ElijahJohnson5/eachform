/**
 * Host menus (ADR-0041): a registered menu does nothing until the host's layout renders it from
 * `resolveNavigation` (a tenant's profile would never show), and feature pages a page surface
 * puts in navigation can only be placed in a menu that lists that surface under `pages`.
 */

import { readFileSync, statSync } from 'node:fs';
import { relative, sep } from 'node:path';

import { sourceFiles } from './doctor-files.ts';

/** Source files that render a menu from `resolveNavigation`, relative to `root`. */
function resolvingFiles(root: string): string[] {
  const found: string[] = [];
  for (const file of sourceFiles(root)) {
    try {
      if (statSync(file).size > 512 * 1024) continue;
      if (/\bresolveNavigation\s*\(/u.test(readFileSync(file, 'utf8'))) {
        found.push(relative(root, file).split(sep).join('/'));
      }
    } catch {
      // unreadable: not ours to judge
    }
  }
  return found;
}

/** One menu check's outcome: fine, or a problem (doctor code EF0159). */
export interface NavigationFinding {
  readonly ok: boolean;
  readonly detail: string;
}

/** The menu checks for a server's registrations (none when it registers no menu). */
export function navigationChecks(
  root: string,
  registrations: Readonly<Record<string, readonly string[]>>,
): NavigationFinding[] {
  const menus = registrations['menus'] ?? [];
  if (menus.length === 0) return [];
  const findings: NavigationFinding[] = [];
  const listed = new Set(registrations['menuPages'] ?? []);
  const unlisted = (registrations['navigablePages'] ?? []).filter((name) => !listed.has(name));
  const resolving = resolvingFiles(root);
  if (resolving.length === 0) {
    findings.push({
      ok: false,
      detail: `${menus.join(', ')} ${menus.length === 1 ? 'is' : 'are'} registered but no file calls resolveNavigation: a tenant's menu profile would never show`,
    });
  }
  if (unlisted.length > 0) {
    findings.push({
      ok: false,
      detail: `feature pages of ${unlisted.join(', ')} are in no menu's pages: a menu profile cannot place them`,
    });
  }
  if (findings.length === 0) {
    findings.push({
      ok: true,
      detail: `${menus.join(', ')} rendered from resolveNavigation in ${resolving[0] ?? ''}`,
    });
  }
  return findings;
}
