// Batch job completion for operators: `pnpm complete-jobs --tenant tenant-a --user <email> <job-id>...`
import { adaptive } from '../server/adaptive.ts';
import { closeDb } from '../server/db/client.ts';
import { runCompleteJobs } from '../server/jobs/complete-jobs-batch.ts';

// A fresh process's first HTTP request takes longer than the 100 ms guard budget (Node loads its
// HTTP client lazily), so the first guarded job would fail closed. Probe the runtime once first.
await adaptive.runtimeHealth();

try {
  process.exitCode = await runCompleteJobs(process.argv.slice(2), console);
} finally {
  await closeDb();
}
