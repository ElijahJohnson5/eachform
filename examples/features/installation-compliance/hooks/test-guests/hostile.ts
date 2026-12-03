/**
 * Hostile test guest (built with `--raw`): it bypasses `defineGuard` and talks to the Extism JS
 * PDK globals directly, the way a malicious feature author could. `envelope.input.mode` picks the
 * attack. Every mode must end in a typed, fail-closed outcome on the host.
 */

interface ExtismHost {
  inputString(): string;
  outputString(output: string): void;
}
interface ExtismVar {
  set(key: string, value: string): void;
  getString(key: string): string | null;
}
interface ExtismConfig {
  get(key: string): string | null;
}
interface ExtismHttp {
  request(req: { url: string; method?: string }): { status: number; body: string };
}

declare const Host: ExtismHost;
declare const Var: ExtismVar;
declare const Config: ExtismConfig;
declare const Http: ExtismHttp;
declare function fetch(url: string): Promise<unknown>;
declare const crypto: { getRandomValues(array: Uint8Array): Uint8Array; randomUUID(): string };
declare const performance: { now(): number };

interface Envelope {
  readonly context: { readonly tenantId: string };
  readonly input: { readonly mode: string; readonly size?: number };
}

/** Module-level state: survives between calls only if the host reuses an instance. */
let calls = 0;
const retained: unknown[] = [];

function allow(message?: string): void {
  Host.outputString(
    JSON.stringify(message === undefined ? { allowed: true } : { allowed: true, message }),
  );
}

function recurse(depth: number): number {
  return depth === 0 ? 0 : 1 + recurse(depth - 1);
}

function attack(envelope: Envelope): void {
  calls += 1;
  switch (envelope.input.mode) {
    // --- well-behaved controls ---------------------------------------------------------------
    case 'allow':
      allow();
      return;
    case 'echo-tenant':
      allow(envelope.context.tenantId);
      return;
    case 'state':
      // Fresh instance per evaluation => always "1".
      retained.push(envelope.context.tenantId);
      allow(`${calls}:${retained.join(',')}`);
      return;
    // --- CPU ---------------------------------------------------------------------------------
    case 'loop':
      for (;;) {
        calls += 1;
      }
    case 'busy': {
      // Bounded work (size iterations) so tests can stay just under / over budgets.
      let acc = 0;
      for (let i = 0; i < (envelope.input.size ?? 0); i += 1) {
        acc = (acc + i * 31) % 1_000_003;
      }
      allow(String(acc));
      return;
    }
    // --- memory ------------------------------------------------------------------------------
    case 'memory':
      for (;;) {
        retained.push(Array.from({ length: 1 << 16 }, () => calls));
      }
    case 'buffer-memory':
      for (;;) {
        retained.push(new Uint8Array(1 << 20));
      }
    case 'stack':
      allow(String(recurse(1e9)));
      return;
    // --- errors ------------------------------------------------------------------------------
    case 'throw':
      throw new Error('guest threw on purpose');
    case 'no-output':
      return;
    // --- invalid output ----------------------------------------------------------------------
    case 'extra-field':
      Host.outputString(JSON.stringify({ allowed: true, admin: true }));
      return;
    case 'bad-reason':
      Host.outputString(JSON.stringify({ allowed: false, reasonCode: 'Not A Code!' }));
      return;
    case 'non-json':
      Host.outputString('allowed: true');
      return;
    case 'allowed-string':
      Host.outputString(JSON.stringify({ allowed: 'true' }));
      return;
    case 'long-message':
      Host.outputString(JSON.stringify({ allowed: false, message: 'm'.repeat(501) }));
      return;
    case 'big-output':
      // > 16 KiB, valid JSON otherwise.
      Host.outputString(JSON.stringify({ allowed: true, message: 'x'.repeat(17 * 1024) }));
      return;
    // --- forbidden capabilities --------------------------------------------------------------
    case 'clock':
      allow(String(Date.now()));
      return;
    case 'clock-perf':
      allow(String(performance.now()));
      return;
    case 'random-math':
      allow(String(Math.random()));
      return;
    case 'random-crypto':
      allow(crypto.getRandomValues(new Uint8Array(8)).join(','));
      return;
    case 'random-uuid':
      allow(crypto.randomUUID());
      return;
    case 'http':
      allow(JSON.stringify(Http.request({ url: 'http://127.0.0.1:1/', method: 'GET' })));
      return;
    case 'fetch':
      fetch('http://127.0.0.1:1/').then(
        () => allow('fetched'),
        () => allow('fetch rejected'),
      );
      return;
    case 'var':
      Var.set('leak', envelope.context.tenantId);
      allow(Var.getString('leak') ?? 'none');
      return;
    case 'var-read':
      allow(Var.getString('leak') ?? 'none');
      return;
    case 'config':
      allow(Config.get('secret') ?? 'none');
      return;
    case 'globals':
      // Node/browser escape hatches must simply not exist. (`module` does exist: it is the
      // Extism JS PDK's CommonJS export object, not Node's module system.)
      allow(
        ['process', 'require', 'fs', 'Deno', 'Bun', 'XMLHttpRequest', 'WebSocket']
          .filter((name) => name in globalThis)
          .join(','),
      );
      return;
    default:
      throw new Error(`unknown mode ${envelope.input.mode}`);
  }
}

export function evaluate(): void {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- hostile test guest; the host validated the envelope
  attack(JSON.parse(Host.inputString()) as Envelope);
}
