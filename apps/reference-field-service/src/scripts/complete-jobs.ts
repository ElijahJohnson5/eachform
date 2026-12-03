// Batch job completion for operators: `pnpm complete-jobs --tenant tenant-a --user <email> <job-id>...`
import { closeDb } from '../server/db/client.ts';
import { runCompleteJobs } from '../server/jobs/complete-jobs-batch.ts';

try {
  process.exitCode = await runCompleteJobs(process.argv.slice(2), console);
} finally {
  await closeDb();
}
