import 'server-only';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { GuardBlockedError } from '@adaptive/server';

import { loadActorByEmail } from '../auth/actor.ts';
import { getDb } from '../db/client.ts';
import { completeJob } from './complete-job.ts';
import { isJobError } from './errors.ts';

export const COMPLETE_JOBS_USAGE = `Usage: complete-jobs --tenant <org external id> --user <email> [--file <ids.txt>] [job-id ...]

Completes each job as the given member of the organization, through the same completion
service as the web app and the REST API. Job ids come from the arguments and/or a file with one
id per line (blank lines and lines starting with # are ignored).

Exit status: 0 if every job was completed, 1 if any failed, 2 on usage errors.`;

export type BatchOutcome =
  | { readonly jobId: string; readonly ok: true }
  | {
      readonly jobId: string;
      readonly ok: false;
      readonly error: string;
      readonly message: string;
    };

interface Output {
  log(line: string): void;
  error(line: string): void;
}

/** Runs the `complete-jobs` command. Returns the process exit status. */
export async function runCompleteJobs(argv: readonly string[], out: Output): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        tenant: { type: 'string' },
        user: { type: 'string' },
        file: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (error) {
    out.error(
      `${error instanceof Error ? error.message : String(error)}\n\n${COMPLETE_JOBS_USAGE}`,
    );
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help === true) {
    out.log(COMPLETE_JOBS_USAGE);
    return 0;
  }
  if (values.tenant === undefined || values.user === undefined) {
    out.error(`--tenant and --user are required\n\n${COMPLETE_JOBS_USAGE}`);
    return 2;
  }
  const jobIds = [...positionals];
  if (values.file !== undefined) {
    const lines = (await readFile(values.file, 'utf8')).split('\n').map((l) => l.trim());
    jobIds.push(...lines.filter((l) => l !== '' && !l.startsWith('#')));
  }
  if (jobIds.length === 0) {
    out.error(`no job ids given\n\n${COMPLETE_JOBS_USAGE}`);
    return 2;
  }

  const actor = await loadActorByEmail(getDb(), values.tenant, values.user);
  if (actor === null) {
    out.error(`${values.user} is not a member of ${values.tenant}`);
    return 2;
  }

  const outcomes: BatchOutcome[] = [];
  for (const jobId of jobIds) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one job at a time, in the order given
      await completeJob(actor, jobId);
      outcomes.push({ jobId, ok: true });
      out.log(`${jobId}\tcompleted`);
    } catch (error) {
      if (!isJobError(error)) throw error;
      const message = error instanceof GuardBlockedError ? error.detail : error.message;
      outcomes.push({ jobId, ok: false, error: error.code, message });
      out.log(`${jobId}\tfailed\t${error.code}\t${message}`);
    }
  }
  const failed = outcomes.filter((o) => !o.ok).length;
  out.log(`${outcomes.length - failed} completed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}
