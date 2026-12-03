// Replaces all data with the demo organizations, users and jobs: `pnpm db:seed`.
import { closeDb, getDb } from '../server/db/client.ts';
import { DEMO_PASSWORD, USERS } from '../server/db/seed-data.ts';
import { seed } from '../server/db/seed.ts';

try {
  await seed(getDb());
  console.log(`Seeded. Sign in with any of these (password "${DEMO_PASSWORD}"):`);
  for (const user of Object.values(USERS)) {
    console.log(`  ${user.email.padEnd(24)} ${user.role.padEnd(11)} API token ${user.apiToken}`);
  }
} finally {
  await closeDb();
}
