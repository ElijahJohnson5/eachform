// Issues an API token: `pnpm create-api-token --tenant tenant-a --user <email> [--name <label>]`.
import { parseArgs } from 'node:util';

import { loadActorByEmail } from '../server/auth/actor.ts';
import { createApiToken } from '../server/auth/sessions.ts';
import { closeDb, getDb } from '../server/db/client.ts';

const { values } = parseArgs({
  options: {
    tenant: { type: 'string' },
    user: { type: 'string' },
    name: { type: 'string', default: 'API token' },
  },
});

try {
  if (values.tenant === undefined || values.user === undefined) {
    console.error(
      'Usage: create-api-token --tenant <org external id> --user <email> [--name <label>]',
    );
    process.exitCode = 2;
  } else {
    const actor = await loadActorByEmail(getDb(), values.tenant, values.user);
    if (actor === null) {
      console.error(`${values.user} is not a member of ${values.tenant}`);
      process.exitCode = 2;
    } else {
      console.log(await createApiToken(getDb(), actor, values.name));
    }
  }
} finally {
  await closeDb();
}
