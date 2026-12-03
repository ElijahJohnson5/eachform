import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import { readJob, useSeededDatabase } from '../../test/db.ts';
import { JOBS, USERS } from '../db/seed-data.ts';
import { runCompleteJobs } from './complete-jobs-batch.ts';

useSeededDatabase();

function capture() {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    out: { log: (l: string) => lines.push(l), error: (l: string) => errors.push(l) },
    lines,
    errors,
  };
}

describe('complete-jobs batch', () => {
  it('completes each listed job as the given user', async () => {
    const { out, lines } = capture();
    const code = await runCompleteJobs(
      [
        '--tenant',
        'tenant-a',
        '--user',
        USERS.acmeSupervisor.email,
        JOBS.acmeCommercialHigh.id,
        JOBS.acmeCommercialLow.id,
      ],
      out,
    );
    expect(code).toBe(0);
    expect(lines).toEqual([
      `${JOBS.acmeCommercialHigh.id}\tcompleted`,
      `${JOBS.acmeCommercialLow.id}\tcompleted`,
      '2 completed, 0 failed',
    ]);
    const stored = await Promise.all(
      [JOBS.acmeCommercialHigh, JOBS.acmeCommercialLow].map((job) => readJob(job.id)),
    );
    for (const job of stored) {
      expect(job).toMatchObject({ status: 'completed', completedBy: USERS.acmeSupervisor.id });
    }
  });

  it('applies the same permissions as the app and reports each failure', async () => {
    const { out, lines } = capture();
    const code = await runCompleteJobs(
      [
        '--tenant',
        'tenant-a',
        '--user',
        USERS.acmeTech2.email,
        JOBS.acmeCommercialLow.id, // assigned to tech2
        JOBS.acmeCommercialHigh.id, // assigned to tech1
        JOBS.birchCommercialHigh.id, // other organization
        JOBS.acmeCompleted.id, // already completed
      ],
      out,
    );
    expect(code).toBe(1);
    expect(lines).toEqual([
      `${JOBS.acmeCommercialLow.id}\tcompleted`,
      `${JOBS.acmeCommercialHigh.id}\tfailed\tjob_not_found\tjob ${JOBS.acmeCommercialHigh.id} not found`,
      `${JOBS.birchCommercialHigh.id}\tfailed\tjob_not_found\tjob ${JOBS.birchCommercialHigh.id} not found`,
      `${JOBS.acmeCompleted.id}\tfailed\tjob_already_completed\tjob ${JOBS.acmeCompleted.id} is already completed`,
      '1 completed, 3 failed',
    ]);
    expect((await readJob(JOBS.acmeCommercialHigh.id)).status).toBe('in_progress');
    expect((await readJob(JOBS.birchCommercialHigh.id)).status).toBe('in_progress');
  });

  it('reads job ids from a file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'complete-jobs-'));
    try {
      const file = join(dir, 'ids.txt');
      await writeFile(
        file,
        `# morning batch\n${JOBS.birchCommercialLow.id}\n\n${JOBS.birchStandard.id}\n`,
      );
      const { out } = capture();
      const code = await runCompleteJobs(
        ['--tenant', 'tenant-b', '--user', USERS.birchTech1.email, '--file', file],
        out,
      );
      expect(code).toBe(0);
      expect((await readJob(JOBS.birchStandard.id)).completedBy).toBe(USERS.birchTech1.id);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('refuses users who are not members of the organization', async () => {
    const { out, errors } = capture();
    const code = await runCompleteJobs(
      ['--tenant', 'tenant-a', '--user', USERS.birchAdmin.email, JOBS.acmeCommercialHigh.id],
      out,
    );
    expect(code).toBe(2);
    expect(errors).toEqual([`${USERS.birchAdmin.email} is not a member of tenant-a`]);
    expect((await readJob(JOBS.acmeCommercialHigh.id)).status).toBe('in_progress');
  });

  it('rejects incomplete usage', async () => {
    const usages = [
      [],
      ['--tenant', 'tenant-a'],
      ['--tenant', 'tenant-a', '--user', 'x@y'],
      ['--bogus'],
    ];
    const codes = await Promise.all(usages.map((argv) => runCompleteJobs(argv, capture().out)));
    expect(codes).toEqual([2, 2, 2, 2]);
  });

  it('runs as a script through `pnpm complete-jobs`', async () => {
    const appDir = fileURLToPath(new URL('../../..', import.meta.url));
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--conditions=react-server',
        'src/scripts/complete-jobs.ts',
        '--tenant',
        'tenant-a',
        '--user',
        USERS.acmeTech1.email,
        JOBS.acmeStandardHigh.id,
      ],
      { cwd: appDir, env: process.env },
    );
    expect(stdout).toBe(`${JOBS.acmeStandardHigh.id}\tcompleted\n1 completed, 0 failed\n`);
    expect((await readJob(JOBS.acmeStandardHigh.id)).completedBy).toBe(USERS.acmeTech1.id);
  });
});
