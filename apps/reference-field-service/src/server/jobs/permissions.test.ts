import { describe, expect, it } from 'vitest';

import { canAccessJob } from './permissions.ts';

const job = { tenantId: 'org_a', assignedTechnicianId: 'usr_tech' };

describe('canAccessJob', () => {
  it('lets technicians access only jobs assigned to them', () => {
    expect(canAccessJob({ userId: 'usr_tech', tenantId: 'org_a', role: 'technician' }, job)).toBe(
      true,
    );
    expect(canAccessJob({ userId: 'usr_other', tenantId: 'org_a', role: 'technician' }, job)).toBe(
      false,
    );
    expect(
      canAccessJob(
        { userId: 'usr_tech', tenantId: 'org_a', role: 'technician' },
        { ...job, assignedTechnicianId: null },
      ),
    ).toBe(false);
  });

  it('lets supervisors and admins access every job of their organization', () => {
    for (const role of ['supervisor', 'admin'] as const) {
      expect(canAccessJob({ userId: 'usr_x', tenantId: 'org_a', role }, job)).toBe(true);
    }
  });

  it('never grants access across organizations', () => {
    for (const role of ['technician', 'supervisor', 'admin'] as const) {
      expect(canAccessJob({ userId: 'usr_tech', tenantId: 'org_b', role }, job)).toBe(false);
    }
  });
});
