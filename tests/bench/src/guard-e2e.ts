/**
 * End-to-end guard latency benchmark (`mise run bench:guard-e2e`).
 *
 * The real path of a guarded operation: `@eachform/server` `evaluate` (input validation,
 * envelope, HMAC request signature) → HTTP/1.1 over loopback → the release `eachform-runtime`
 * binary (signature, nonce, envelope and hook-input validation, sandbox) → response MAC → the
 * SDK's MAC and outcome verification. The guard is the reference `installation-compliance`
 * bundle (`mise run feature:bundle`), installed once for one tenant and as three features for
 * another.
 *
 * Measures cold starts (fresh runtime process; fresh Node process including the DX1 warm-up),
 * warm latency paced at 50 rps and unpaced for 1 and 3 guards, and splits each warm call into
 * sandbox, runtime HTTP/auth and client time using the runtime's own timings (JSON logs). Writes
 * `target/bench-guard-e2e/results.json` and prints Markdown tables.
 *
 * Environment: BENCH_SECONDS (paced run length, default 20), BENCH_UNPACED (calls per unpaced
 * run, default 2000), BENCH_COLD_RUNS (fresh Node processes, default 10), BENCH_RUNTIME_RESTARTS
 * (fresh runtime processes, default 3), BENCH_RUNTIME_PORT (default 7200), BENCH_RUNTIME_BIN.
 */

/* oxlint-disable no-await-in-loop -- a latency benchmark runs its calls and processes one at a time on purpose */

import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  APP_ID,
  ENVIRONMENT,
  TENANT_ONE_GUARD,
  TENANT_THREE_GUARDS,
  completionInput,
  contextFor,
  createHost,
} from './host.ts';
import type { BenchHost } from './host.ts';
import { ms, summarize } from './stats.ts';
import type { Summary } from './stats.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const OUT = join(REPO, 'target/bench-guard-e2e');
const CONFIG_DIR = join(OUT, 'config');
const COLD_START = fileURLToPath(new URL('cold-start.ts', import.meta.url));

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number`);
  return value;
}

const SECONDS = envNumber('BENCH_SECONDS', 20);
const UNPACED = envNumber('BENCH_UNPACED', 2000);
const COLD_RUNS = envNumber('BENCH_COLD_RUNS', 10);
const RESTARTS = envNumber('BENCH_RUNTIME_RESTARTS', 3);
const PORT = envNumber('BENCH_RUNTIME_PORT', 7200);
const RUNTIME_BIN =
  process.env['BENCH_RUNTIME_BIN'] ?? join(REPO, 'target/release/eachform-runtime');
const RATE = 50;
const WARM_UP_CALLS = 200;
/** Wait before the first guard in the "settled" cold runs: past the SDK's 1 s warm-up bound. */
const SETTLE_MS = 1500;
const KEY_ID = 'bench';
const SECRET = randomBytes(32).toString('hex');
const URL_BASE = `http://127.0.0.1:${PORT}`;
const FEATURE = 'installation-compliance';
const FEATURES = [FEATURE, `${FEATURE}-2`, `${FEATURE}-3`];

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

// ---------------------------------------------------------------------------------------------
// Runtime configuration and process
// ---------------------------------------------------------------------------------------------

/** The reference app's contract and three copies of the built bundle (different feature ids). */
async function prepareConfig(): Promise<void> {
  await rm(CONFIG_DIR, { recursive: true, force: true });
  await mkdir(join(CONFIG_DIR, 'features'), { recursive: true });
  await cp(
    join(REPO, 'apps/reference-field-service/adaptive/contracts/fieldservice.contract.json'),
    join(CONFIG_DIR, 'contract.json'),
  );
  for (const id of FEATURES) {
    const dir = join(CONFIG_DIR, 'features', id);
    await cp(join(REPO, 'target/features', FEATURE), dir, { recursive: true });
    const manifestPath = join(dir, 'manifest.json');
    const manifest: { id: string } = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.id = id;
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  }
  const config = {
    protocol: 1,
    appId: APP_ID,
    environment: ENVIRONMENT,
    generation: 1,
    contract: 'contract.json',
    features: Object.fromEntries(FEATURES.map((id) => [id, { bundle: `features/${id}` }])),
    installations: [
      { tenantId: TENANT_ONE_GUARD, feature: FEATURE, grants: [] },
      ...FEATURES.map((id) => ({ tenantId: TENANT_THREE_GUARDS, feature: id, grants: [] })),
    ],
  };
  await writeFile(join(CONFIG_DIR, 'adaptive.local.json'), `${JSON.stringify(config, null, 2)}\n`);
}

/** A structured runtime log line (`EACHFORM_RUNTIME_LOG_FORMAT=json`, flattened). */
interface LogLine {
  readonly message?: string;
  readonly path?: string;
  readonly trace_id?: string;
  readonly elapsed_ms?: number;
}

interface RuntimeProcess {
  readonly child: ChildProcess;
  /** Spawn to the first healthy `GET /v1/health` with a known installation state. */
  readonly readyMs: number;
  readonly runtimeVersion: string;
  /** Request and evaluation log lines since the last {@link RuntimeProcess.drain}. */
  drain(): LogLine[];
  stop(): Promise<void>;
}

async function startRuntime(): Promise<RuntimeProcess> {
  const started = performance.now();
  const child = spawn(
    RUNTIME_BIN,
    ['serve', '--listen', `127.0.0.1:${PORT}`, '--config', join(CONFIG_DIR, 'adaptive.local.json')],
    {
      env: {
        ...process.env,
        EACHFORM_RUNTIME_KEYS: `${KEY_ID}:${SECRET}`,
        EACHFORM_RUNTIME_LOG_FORMAT: 'json',
        EACHFORM_RUNTIME_LOG: 'info',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let lines: LogLine[] = [];
  const errors: string[] = [];
  if (child.stderr) {
    createInterface({ input: child.stderr }).on('line', (text) => {
      try {
        const line: LogLine & { level?: string } = JSON.parse(text);
        if (line.message === 'guard evaluated' || line.message === 'request') lines.push(line);
        if (line.level === 'ERROR') errors.push(text);
      } catch {
        errors.push(text);
      }
    });
  }
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  let runtimeVersion = '';
  for (;;) {
    if (child.exitCode !== null) throw new Error(`runtime exited: ${errors.join('\n')}`);
    if (performance.now() - started > 60_000) throw new Error('runtime did not become healthy');
    try {
      const response = await fetch(`${URL_BASE}/v1/health`);
      const health: { installationState?: string; runtimeVersion?: string } = JSON.parse(
        await response.text(),
      );
      if (response.ok && health.installationState === 'known') {
        runtimeVersion = health.runtimeVersion ?? '';
        break;
      }
    } catch {
      // Not listening yet.
    }
    await sleep(5);
  }
  const readyMs = performance.now() - started;
  return {
    child,
    readyMs,
    runtimeVersion,
    drain: () => {
      const drained = lines;
      lines = [];
      return drained;
    },
    stop: async () => {
      child.kill('SIGTERM');
      await exited;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Measurements
// ---------------------------------------------------------------------------------------------

interface ColdSample {
  readonly outcome: string;
  readonly kind: string | null;
  readonly processMs: number;
  readonly importMs: number;
  readonly firstCallMs: number;
  readonly secondCallMs: number;
  /** Spawn of the Node process to its report, as the parent sees it. */
  readonly wallMs: number;
}

const execFileAsync = promisify(execFile);

/** One fresh Node process: create the SDK and evaluate one guard immediately. */
async function coldNodeProcess(tenant: string, settleMs = 0): Promise<ColdSample> {
  const started = performance.now();
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      '--conditions=@eachform/source',
      COLD_START,
      URL_BASE,
      KEY_ID,
      SECRET,
      tenant,
      ...(settleMs > 0 ? [String(settleMs)] : []),
    ],
    { cwd: REPO },
  );
  const wallMs = performance.now() - started;
  const report: Omit<ColdSample, 'wallMs'> = JSON.parse(stdout.trim());
  return { ...report, wallMs };
}

interface Call {
  readonly traceId: string;
  readonly totalMs: number;
  readonly outcome: string;
}

interface Breakdown {
  /** Runtime: envelope decode and hook-input validation, admission, sandbox (`guard evaluated`). */
  readonly sandbox: Summary;
  /** Runtime: body read, signature and nonce checks, response serialization and MAC. */
  readonly runtimeHttp: Summary;
  /** SDK and transport: validation, envelope, signing, HTTP client, loopback, MAC check. */
  readonly client: Summary;
  /** Share of the mean total spent outside the sandbox (runtime HTTP/auth plus client). */
  readonly httpAuthShare: number;
  /** Share of the mean total spent in `guard evaluated`. */
  readonly sandboxShare: number;
  readonly matched: number;
}

interface RunResult {
  readonly label: string;
  readonly guards: number;
  readonly mode: string;
  readonly total: Summary;
  readonly outcomes: Record<string, number>;
  readonly breakdown: Breakdown | null;
  readonly loadBefore: number[];
  readonly loadAfter: number[];
  readonly seconds: number;
}

function traceId(): string {
  return randomBytes(16).toString('hex');
}

async function call(host: BenchHost, tenant: string): Promise<Call> {
  const id = traceId();
  const started = performance.now();
  const decision = await host.guard.evaluate(completionInput(), {
    context: contextFor(tenant),
    traceId: id,
  });
  const totalMs = performance.now() - started;
  const outcome =
    decision.outcome === 'unavailable'
      ? `unavailable:${decision.unavailable.kind}`
      : decision.outcome;
  return { traceId: id, totalMs, outcome };
}

/**
 * Splits each call using the runtime's log lines. Within one connection's request, the runtime
 * logs `guard evaluated` (with the trace id) and then `request` (the whole signed route). Calls
 * that overlap would make the pairing ambiguous, so runs with requests in flight concurrently
 * skip it.
 */
function breakdown(calls: readonly Call[], lines: readonly LogLine[]): Breakdown | null {
  const totals = new Map(calls.map((c) => [c.traceId, c.totalMs]));
  const sandbox: number[] = [];
  const runtimeHttp: number[] = [];
  const client: number[] = [];
  const pending: Array<{ trace: string; evaluated: number }> = [];
  for (const line of lines) {
    if (line.message === 'guard evaluated' && line.trace_id && line.elapsed_ms !== undefined) {
      pending.push({ trace: line.trace_id, evaluated: line.elapsed_ms });
    } else if (
      line.message === 'request' &&
      line.path === '/v1/evaluate-guard' &&
      line.elapsed_ms !== undefined
    ) {
      const evaluation = pending.shift();
      const total = evaluation && totals.get(evaluation.trace);
      if (!evaluation || total === undefined) continue;
      sandbox.push(evaluation.evaluated);
      runtimeHttp.push(Math.max(0, line.elapsed_ms - evaluation.evaluated));
      client.push(Math.max(0, total - line.elapsed_ms));
    }
  }
  if (sandbox.length === 0) return null;
  const all = mean(sandbox) + mean(runtimeHttp) + mean(client);
  return {
    sandbox: summarize(sandbox),
    runtimeHttp: summarize(runtimeHttp),
    client: summarize(client),
    httpAuthShare: (mean(runtimeHttp) + mean(client)) / all,
    sandboxShare: mean(sandbox) / all,
    matched: sandbox.length,
  };
}

function mean(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function countOutcomes(calls: readonly Call[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { outcome } of calls) counts[outcome] = (counts[outcome] ?? 0) + 1;
  return counts;
}

async function warm(host: BenchHost, tenant: string): Promise<void> {
  for (let i = 0; i < WARM_UP_CALLS; i += 1) await call(host, tenant);
}

/** Open loop at `RATE` per second: each call starts on schedule, whatever is in flight. */
async function paced(host: BenchHost, tenant: string): Promise<Call[]> {
  const count = Math.round(SECONDS * RATE);
  const interval = 1000 / RATE;
  const start = performance.now();
  const inflight: Array<Promise<Call>> = [];
  for (let i = 0; i < count; i += 1) {
    const wait = start + i * interval - performance.now();
    if (wait > 0) await sleep(wait);
    inflight.push(call(host, tenant));
  }
  return Promise.all(inflight);
}

/** Closed loop: the next call starts when the previous one returns. */
async function unpaced(host: BenchHost, tenant: string): Promise<Call[]> {
  const calls: Call[] = [];
  for (let i = 0; i < UNPACED; i += 1) calls.push(await call(host, tenant));
  return calls;
}

/** `width` closed loops at once (throughput; no breakdown). */
async function concurrent(host: BenchHost, tenant: string, width: number): Promise<Call[]> {
  const per = Math.ceil(UNPACED / width);
  const loops = Array.from({ length: width }, async () => {
    const calls: Call[] = [];
    for (let i = 0; i < per; i += 1) calls.push(await call(host, tenant));
    return calls;
  });
  return (await Promise.all(loops)).flat();
}

async function measure(
  runtime: RuntimeProcess,
  label: string,
  guards: number,
  mode: string,
  run: () => Promise<Call[]>,
  withBreakdown: boolean,
): Promise<RunResult> {
  const loadBefore = os.loadavg();
  runtime.drain();
  const started = performance.now();
  const calls = await run();
  const seconds = (performance.now() - started) / 1000;
  await sleep(200); // let the runtime's last log lines arrive
  const lines = runtime.drain();
  const result: RunResult = {
    label,
    guards,
    mode,
    total: summarize(calls.map((c) => c.totalMs)),
    outcomes: countOutcomes(calls),
    breakdown: withBreakdown ? breakdown(calls, lines) : null,
    loadBefore,
    loadAfter: os.loadavg(),
    seconds,
  };
  out(
    `  ${label}: p50 ${ms(result.total.p50)} p95 ${ms(result.total.p95)} p99 ${ms(result.total.p99)} ms ` +
      `(n ${result.total.n}, ${JSON.stringify(result.outcomes)}, load ${loadBefore[0]?.toFixed(1)})`,
  );
  return result;
}

// ---------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------

function machine(): Record<string, unknown> {
  const cpus = os.cpus();
  return {
    cpuModel: cpus[0]?.model ?? 'unknown',
    logicalCpus: cpus.length,
    memoryGiB: Math.round((os.totalmem() / 2 ** 30) * 10) / 10,
    os: `${os.type()} ${os.release()}`,
    node: process.version,
    loadAverage: os.loadavg(),
  };
}

function row(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}

async function main(): Promise<void> {
  out('# End-to-end guard latency (SDK → signed HTTP → runtime → sandbox → MAC)');
  out();
  out(`machine: ${JSON.stringify(machine())}`);
  await prepareConfig();

  // Cold: fresh runtime processes, each followed by one fresh Node process (both cold).
  const runtimeStarts: number[] = [];
  const bothCold: ColdSample[] = [];
  for (let i = 0; i < RESTARTS; i += 1) {
    const runtime = await startRuntime();
    runtimeStarts.push(runtime.readyMs);
    bothCold.push(await coldNodeProcess(TENANT_ONE_GUARD));
    await runtime.stop();
  }
  out(`runtime start → healthy: ${runtimeStarts.map(ms).join(', ')} ms`);

  const runtime = await startRuntime();
  out(`runtime ${runtime.runtimeVersion} ready in ${ms(runtime.readyMs)} ms`);
  // Cold Node processes against a warm runtime.
  const nodeCold: ColdSample[] = [];
  for (let i = 0; i < COLD_RUNS; i += 1) nodeCold.push(await coldNodeProcess(TENANT_ONE_GUARD));
  // Fresh Node processes whose first guard comes after the warm-up finished.
  const nodeSettled: ColdSample[] = [];
  for (let i = 0; i < COLD_RUNS; i += 1) {
    nodeSettled.push(await coldNodeProcess(TENANT_ONE_GUARD, SETTLE_MS));
  }
  out(
    `fresh Node process, first guard: ${nodeCold.map((c) => `${ms(c.firstCallMs)}/${c.outcome}`).join(', ')}`,
  );

  const host = createHost(URL_BASE, KEY_ID, SECRET);
  await warm(host, TENANT_ONE_GUARD);
  await warm(host, TENANT_THREE_GUARDS);

  const runs: RunResult[] = [];
  for (const [tenant, guards] of [
    [TENANT_ONE_GUARD, 1],
    [TENANT_THREE_GUARDS, 3],
  ] as const) {
    runs.push(
      await measure(
        runtime,
        `${guards} guard${guards > 1 ? 's' : ''}, paced ${RATE} rps, ${SECONDS} s`,
        guards,
        'paced',
        () => paced(host, tenant),
        true,
      ),
    );
    runs.push(
      await measure(
        runtime,
        `${guards} guard${guards > 1 ? 's' : ''}, unpaced (sequential)`,
        guards,
        'unpaced',
        () => unpaced(host, tenant),
        true,
      ),
    );
  }
  runs.push(
    await measure(
      runtime,
      '1 guard, unpaced, 8 in flight',
      1,
      'concurrent-8',
      () => concurrent(host, TENANT_ONE_GUARD, 8),
      false,
    ),
  );
  await runtime.stop();

  const results = {
    date: new Date().toISOString(),
    machine: machine(),
    settings: { SECONDS, UNPACED, COLD_RUNS, RESTARTS, RATE, WARM_UP_CALLS },
    runtimeVersion: runtime.runtimeVersion,
    cold: {
      runtimeStartMs: summarize(runtimeStarts),
      freshRuntimeAndNode: bothCold,
      freshNode: nodeCold,
      freshNodeFirstCall: summarize(nodeCold.map((c) => c.firstCallMs)),
      freshNodeSecondCall: summarize(nodeCold.map((c) => c.secondCallMs)),
      freshNodeSettled: nodeSettled,
      freshNodeSettledFirstCall: summarize(nodeSettled.map((c) => c.firstCallMs)),
      freshNodeProcess: summarize(nodeCold.map((c) => c.processMs)),
      freshNodeImports: summarize(nodeCold.map((c) => c.importMs)),
    },
    runs,
  };
  await mkdir(OUT, { recursive: true });
  await writeFile(join(OUT, 'results.json'), `${JSON.stringify(results, null, 2)}\n`);

  out();
  out('## Cold');
  out();
  out(row(['Scenario', 'n', 'p50 ms', 'max ms', 'outcomes']));
  out(row(['---', '---', '---', '---', '---']));
  const coldRow = (label: string, samples: readonly number[], outcomes: string) => {
    const s = summarize(samples);
    out(row([label, String(s.n), ms(s.p50), ms(s.max), outcomes]));
  };
  const outcomeList = (samples: readonly ColdSample[]) =>
    JSON.stringify(
      countOutcomes(samples.map((s) => ({ traceId: '', totalMs: 0, outcome: s.outcome }))),
    );
  coldRow('Runtime process start → healthy (config load, guard compile)', runtimeStarts, '');
  coldRow(
    'Fresh runtime + fresh Node: createEachformServer → first decision',
    bothCold.map((c) => c.firstCallMs),
    outcomeList(bothCold),
  );
  coldRow(
    'Fresh Node, warm runtime: createEachformServer → first decision',
    nodeCold.map((c) => c.firstCallMs),
    outcomeList(nodeCold),
  );
  coldRow(
    `Fresh Node, warm runtime: first decision ${SETTLE_MS} ms after start (warm-up done)`,
    nodeSettled.map((c) => c.firstCallMs),
    outcomeList(nodeSettled),
  );
  coldRow(
    'Fresh Node, warm runtime: second decision in the same process',
    nodeCold.map((c) => c.secondCallMs),
    '',
  );
  coldRow(
    'Fresh Node: module loading before host code',
    nodeCold.map((c) => c.importMs),
    '',
  );
  coldRow(
    'Fresh Node: process start → first decision',
    nodeCold.map((c) => c.processMs),
    '',
  );
  out();
  out('## Warm');
  out();
  out(row(['Scenario', 'n', 'p50 ms', 'p95 ms', 'p99 ms', 'max ms', 'outcomes', 'load 1m']));
  out(row(['---', '---', '---', '---', '---', '---', '---', '---']));
  for (const run of runs) {
    const t = run.total;
    out(
      row([
        run.label,
        String(t.n),
        ms(t.p50),
        ms(t.p95),
        ms(t.p99),
        ms(t.max),
        JSON.stringify(run.outcomes),
        `${run.loadBefore[0]?.toFixed(1)}→${run.loadAfter[0]?.toFixed(1)}`,
      ]),
    );
  }
  out();
  out('## Where the time goes (p50 ms; share of the mean)');
  out();
  out(
    row([
      'Scenario',
      'sandbox',
      'runtime HTTP/auth/MAC',
      'client + transport',
      'HTTP+auth share',
      'matched',
    ]),
  );
  out(row(['---', '---', '---', '---', '---', '---']));
  for (const run of runs) {
    const b = run.breakdown;
    if (!b) continue;
    out(
      row([
        run.label,
        `${ms(b.sandbox.p50)} (${(b.sandboxShare * 100).toFixed(0)}%)`,
        ms(b.runtimeHttp.p50),
        ms(b.client.p50),
        `${(b.httpAuthShare * 100).toFixed(0)}%`,
        String(b.matched),
      ]),
    );
  }
  out();
  out(`results: ${join(OUT, 'results.json')}`);
}

await main();
