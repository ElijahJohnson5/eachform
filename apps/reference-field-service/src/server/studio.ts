import 'server-only';
import { readFileSync } from 'node:fs';

import { createStudioHandlers, type StudioHandlers } from '@eachform/server/studio';

import { authenticateRequest } from './auth/request-auth.ts';
import { getDb } from './db/client.ts';
import { appOrigin, trustedContextFor } from './eachform-context.ts';
import { eachform } from './eachform.ts';
import { studioAuthoring } from './studio-authoring.ts';

let handlers: StudioHandlers | undefined;

export function studioHandlers(): StudioHandlers | undefined {
  if (handlers) return handlers;
  const url = process.env['EACHFORM_STUDIO_URL'];
  const brokerToken = process.env['EACHFORM_STUDIO_BROKER_TOKEN'];
  const caFile = process.env['EACHFORM_STUDIO_CA_FILE'];
  if (!url || !brokerToken) return undefined;

  try {
    const authoring = studioAuthoring();
    handlers = createStudioHandlers({
      allowedOrigin: appOrigin(),
      controlPlane: {
        url,
        brokerToken,
        ...(caFile ? { tls: { ca: readFileSync(caFile, 'utf8') } } : {}),
      },
      async resolveAuthor(request) {
        const auth = await authenticateRequest(getDb(), request);
        return auth.ok && auth.via === 'session' && auth.actor.role === 'admin'
          ? trustedContextFor(auth.actor)
          : null;
      },
      ...(authoring ? { authoring, authoringBlank: true } : {}),
      // Live read-only draft previews (E4): the draft's pages resolved with our own resources,
      // as the admin, when the environment's policy says so. Writes never run.
      preview: eachform.studioPreview,
    });
    return handlers;
  } catch {
    return undefined;
  }
}
