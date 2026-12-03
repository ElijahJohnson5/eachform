import { describe, expect, it } from 'vitest';

import { useSeededDatabase } from '../../test/db.ts';
import { getDb } from '../db/client.ts';
import { listActionAudit, recordActionAudit } from './action-audit.ts';

useSeededDatabase();

const EVENT = {
  appId: 'app_fieldservice',
  environment: 'development',
  tenantId: 'tenant-a',
  actorId: 'usr_acme_tech1',
  action: 'jobs.recordInspection',
  actionVersion: '1.0.0',
  inputDigest: `sha256:${'a'.repeat(64)}`,
  idempotencyKey: 'b'.repeat(32),
  outcome: 'succeeded',
  traceId: 'c'.repeat(32),
  at: '2026-12-03T10:00:00.000Z',
  durationMs: 12,
} as const;

describe('action audit log', () => {
  it('appends events per organization, in order, with their trigger and outcome', async () => {
    const trigger = {
      feature: 'installation-compliance',
      slot: 'job.details.sidebar',
      panelId: 'inspection-panel',
      kind: 'form',
      id: 'inspection',
    } as const;
    await recordActionAudit({ ...EVENT, trigger });
    await recordActionAudit({ ...EVENT, outcome: 'replayed' });
    await recordActionAudit({ ...EVENT, tenantId: 'tenant-b', outcome: 'denied', code: 'x' });

    const rows = await listActionAudit(getDb(), 'tenant-a', 'jobs.recordInspection');
    expect(rows.map((row) => [row.outcome, row.trigger])).toEqual([
      ['succeeded', trigger],
      ['replayed', null],
    ]);
    expect(rows[0]).toMatchObject({
      actorId: EVENT.actorId,
      inputDigest: EVENT.inputDigest,
      idempotencyKey: EVENT.idempotencyKey,
      traceId: EVENT.traceId,
      durationMs: 12,
      occurredAt: new Date(EVENT.at),
    });
    expect(await listActionAudit(getDb(), 'tenant-b', 'jobs.recordInspection')).toHaveLength(1);
  });
});
