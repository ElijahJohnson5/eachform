// Guard rollout for operators (ADR-0021): `pnpm guard-rollout <stage|attest|activate|suspend|status|check-receipt> --tenant tenant-a ...`
import { closeDb } from '../server/db/client.ts';
import { runGuardRollout } from '../server/eachform/guard-rollout-cli.ts';

try {
  process.exitCode = await runGuardRollout(process.argv.slice(2), console);
} finally {
  await closeDb();
}
