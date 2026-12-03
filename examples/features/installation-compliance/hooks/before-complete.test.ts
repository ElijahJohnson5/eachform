import { describe, expect, it } from 'vitest';

import { type BeforeCompleteInput, checkBeforeComplete } from './before-complete.ts';

function input(
  kind: 'commercial' | 'standard',
  valueCents: number,
  photos: number,
  checklistComplete: boolean,
  approved: boolean | null,
): BeforeCompleteInput {
  return {
    job: { id: 'job_1', kind, valueCents, status: 'in_progress' },
    evidence: {
      verifiedPhotoRefs: Array.from({ length: photos }, (_, i) => ({ id: `ph_${i}` })),
      checklistComplete,
      supervisorApproval: approved === null ? null : { approved, approverId: 'user_9' },
    },
  };
}

describe('installation-compliance job.beforeComplete', () => {
  it('allows 500000 cents without evidence (boundary)', () => {
    expect(checkBeforeComplete(input('commercial', 500_000, 0, false, null))).toEqual({
      allowed: true,
    });
  });

  it('denies 500001 cents without evidence (boundary)', () => {
    expect(checkBeforeComplete(input('commercial', 500_001, 0, false, null))).toMatchObject({
      allowed: false,
      reasonCode: 'compliance.photos_missing',
    });
  });

  it.each([
    [2, true, true, 'compliance.photos_missing'],
    [3, false, true, 'compliance.checklist_incomplete'],
    [3, true, null, 'compliance.supervisor_approval_missing'],
    [3, true, false, 'compliance.supervisor_approval_missing'],
  ] as const)(
    'reports the first failure (%i photos, checklist %s, approval %s)',
    (photos, checklist, approved, code) => {
      expect(
        checkBeforeComplete(input('commercial', 500_001, photos, checklist, approved)),
      ).toMatchObject({
        allowed: false,
        reasonCode: code,
      });
    },
  );

  it('allows fully evidenced high-value and any standard job', () => {
    expect(checkBeforeComplete(input('commercial', 9_000_000, 3, true, true)).allowed).toBe(true);
    expect(checkBeforeComplete(input('standard', 9_000_000, 0, false, null)).allowed).toBe(true);
  });
});
