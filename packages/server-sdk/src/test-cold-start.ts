/**
 * Child-process half of `warm-up.test.ts`: the first guard call of a fresh Node process, made
 * in the same tick as `createAdaptiveServer` (like a lazily imported module in Next.js, or a
 * batch script). Prints one JSON line with the decision and how long the call took. Run with
 * `node --conditions=@adaptive/source`. Test-only; not exported.
 */

import { createAdaptiveServer } from './server.ts';
import { COMPLETION_INPUT_SCHEMA, TENANT_A, completionInput } from './testing.ts';

const [url, keyId, secret, warmUp] = process.argv.slice(2);
if (!url || !keyId || !secret) throw new Error('usage: test-cold-start.ts <url> <keyId> <secret>');

const started = performance.now();
const adaptive = createAdaptiveServer({
  appId: 'app_1',
  environment: 'development',
  runtime: { url, keyId, secret, warmUp: warmUp !== 'no-warm-up' },
  logger: { warn: () => undefined, error: () => undefined },
});
const guard = adaptive.hook('job.beforeComplete', {
  version: '1.0.0',
  description: 'Cold start probe.',
  input: COMPLETION_INPUT_SCHEMA,
  mode: 'guard',
  failurePolicy: 'deny',
  deadlineMs: 100,
});
const decision = await guard.evaluate(completionInput(), { context: TENANT_A });
process.stdout.write(
  `${JSON.stringify({
    outcome: decision.outcome,
    kind: decision.outcome === 'unavailable' ? decision.unavailable.kind : null,
    totalMs: Math.round(performance.now() - started),
  })}\n`,
);
