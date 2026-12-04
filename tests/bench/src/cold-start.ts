/**
 * Child process of `guard-e2e.ts`: the first guarded operation of a fresh Node process. Creates
 * the server SDK (which starts its DX1 connection warm-up) and evaluates one guard in the same
 * tick, like a freshly deployed host whose first request is a guarded completion. Prints one
 * JSON line. Run with `node --conditions=@eachform/source`.
 */

import { setTimeout as sleep } from 'node:timers/promises';

import { TENANT_ONE_GUARD, completionInput, contextFor, createHost } from './host.ts';

const importedAt = performance.now();
const [url, keyId, secret, tenant, settle] = process.argv.slice(2);
if (!url || !keyId || !secret) {
  throw new Error('usage: cold-start.ts <url> <keyId> <secret> [tenant] [settleMs]');
}

const created = performance.now();
const { guard } = createHost(url, keyId, secret);
// With a settle time, the DX1 warm-up has finished before the first guard (a host whose first
// guarded request comes a moment after start); without, the guard waits for it.
if (settle) await sleep(Number(settle));
const started = settle ? performance.now() : created;
const decision = await guard.evaluate(completionInput(), {
  context: contextFor(tenant ?? TENANT_ONE_GUARD),
});
const decided = performance.now();
// The same process's second guard: connection and validators are warm now.
await guard.evaluate(completionInput(), { context: contextFor(tenant ?? TENANT_ONE_GUARD) });
const secondCallMs = performance.now() - decided;
process.stdout.write(
  `${JSON.stringify({
    outcome: decision.outcome,
    kind: decision.outcome === 'unavailable' ? decision.unavailable.kind : null,
    // Process start (Node's time origin) to the decision: module loading, any settle time.
    processMs: decided,
    // Module loading (Node, the SDK, protocol validators) before the host code runs.
    importMs: importedAt,
    // First evaluate (without a settle time: from createEachformServer, warm-up wait included).
    firstCallMs: decided - started,
    secondCallMs,
  })}\n`,
);
