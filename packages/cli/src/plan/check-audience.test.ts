// Page audiences against the reference app's declared roles (ADR-0023).
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { checkPlan } from './check.ts';

const eachform = new URL('../../../../apps/reference-field-service/eachform/', import.meta.url);
const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, eachform), 'utf8'));

const catalog = readJson('contracts/fieldservice.catalog.json');
const contract = readJson('contracts/fieldservice.contract.json');

/** Equipment Management with its first page's audience replaced. */
function withAudience(roles: string[]): unknown {
  const plan = structuredClone(readJson('plans/equipment-management.plan.json'));
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a fixture of known shape
  const pages = (plan as { pages: Record<string, { audience?: unknown }> }).pages;
  const first = pages['equipment'];
  if (first) first.audience = { roles };
  return plan;
}

const codes = (roles: string[]) =>
  checkPlan({ plan: withAudience(roles), catalog, contract }).diagnostics.map((d) => [
    d.code,
    d.severity,
    d.pointer,
  ]);

describe('page audiences', () => {
  it('accepts declared roles the surface admits', () => {
    expect(codes(['supervisor'])).toEqual([]);
  });

  it('refuses a role the app does not describe, naming the declared roles', () => {
    const result = checkPlan({ plan: withAudience(['shop-lead']), catalog, contract });
    expect(result.ok).toBe(false);
    const [diagnostic] = result.diagnostics;
    expect(diagnostic).toMatchObject({
      code: 'plan.audience.unknown_role',
      pointer: '/pages/equipment/audience/roles/0',
    });
    expect(diagnostic?.message).toContain('`admin`, `supervisor`, `technician`');
    expect(diagnostic?.alternative).toContain('Supervisor: sees every job');
  });

  it('warns when the surface rule leaves a declared role out', () => {
    expect(codes(['technician', 'supervisor'])).toEqual([
      ['plan.audience.excluded', 'warning', '/pages/equipment/audience/roles/0'],
    ]);
  });
});
