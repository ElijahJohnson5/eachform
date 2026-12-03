import { describe, expect, it } from 'vitest';

import { canAccessJob, canApproveJobs } from './permissions.ts';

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

describe('canApproveJobs', () => {
  it('lets supervisors and admins approve, never technicians', () => {
    expect(canApproveJobs('supervisor')).toBe(true);
    expect(canApproveJobs('admin')).toBe(true);
    expect(canApproveJobs('technician')).toBe(false);
  });
});
