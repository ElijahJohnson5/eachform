// Applies pending SQL migrations: `pnpm db:migrate`.
import { closeDb, getPool } from '../server/db/client.ts';
import { migrate } from '../server/db/migrate.ts';

try {
  const applied = await migrate(getPool());
  console.log(applied.length === 0 ? 'No pending migrations' : `Applied ${applied.join(', ')}`);
} finally {
  await closeDb();
}
