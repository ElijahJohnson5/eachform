/**
 * `@eachform/server/testing`: a fake Eachform runtime for host tests. Test-only; the main entry
 * point never imports it.
 *
 * It speaks the runtime's private API on an ephemeral loopback port and authenticates exactly
 * like the real runtime (`protocol/README.md`, "Runtime private API"), with the protocol's
 * reference implementation: every request is checked for the four signature headers, a known key
 * id, a timestamp within 30 s, the HMAC over the received bytes and an unseen nonce, and is
 * answered `401` with an empty body otherwise. Every answer to a verified request carries the
 * response MAC, so the SDK under test accepts it only because it is authentic. Guard envelopes
 * and slot requests are validated as protocol documents (`400 invalid_document` otherwise), and
 * each answer is validated as an `evaluation-outcome` / `slot-resolution` before it is sent.
 *
 * Panels are either canonical `slot-resolution` panels as the runtime sends them, or installed
 * panels ({@link FakeInstalledPanel}: a feature's tree, storage and action versions) that the
 * fake resolves per call exactly like the runtime: `slot.*` substituted into resource inputs and
 * record ids (a value that is not a record id withholds the panel), and the `collections`,
 * `forms` and `actions` members derived from the tree ({@link resolveInstalledPanel}).
 *
 * ```ts
 * import { decisions, startFakeRuntime } from '@eachform/server/testing';
 *
 * const runtime = await startFakeRuntime();
 * const eachform = createEachformServer({ ..., runtime: runtime.config });
 * runtime.decide = () => decisions.denied('3 verified photos required');
 * // ... exercise the host; then
 * expect(runtime.calls[0]?.input).toEqual(snapshot);
 * runtime.impostor = true; // answers without the key: the SDK must fail closed
 * ```
 *
 * Phase 3 (managed mode): `generation` and `health` set what health, outcomes and resolutions
 * report (`health.state` `expired` or `unknown` makes every guard answer `snapshot_expired` /
 * `state_unknown` and every slot resolve to no panels, like the runtime), `installationIndex` is
 * what `GET /v1/installation-index` serves (sign one with {@link createTestSigningAuthority}), and
 * `outage` simulates a runtime that is down.
 */

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import { PROTOCOL_VERSION, ProtocolError, parseDocument, validateValue } from '@eachform/protocol';
import type {
  EvaluationOutcome,
  NavigationResolution,
  PageResolution,
  SlotResolution,
} from '@eachform/protocol';
import { SIGNED_REQUEST_HEADERS } from '@eachform/protocol/signing';

import { deriveAttestationKey } from './attestation.ts';
import { decisions } from './fake-runtime-api.ts';
import type {
  FakeDecision,
  FakeHealthState,
  FakePage,
  FakeRuntime,
  FakeRuntimeOptions,
  GuardCall,
  NavigationCall,
  PageCall,
  SlotCall,
} from './fake-runtime-api.ts';
import { defaultAttestation, readinessAnswer, receiptHeaders } from './fake-runtime-attest.ts';
import {
  bodyBytes,
  decodeSecret,
  responseMacHeaders,
  single,
  verifySignature,
} from './fake-runtime-auth.ts';
import type { RecordedRequest } from './fake-runtime-auth.ts';
import { fakePagePlace, resolveInstalledPanel } from './fake-runtime-panels.ts';
import type { FakePanel } from './fake-runtime-panels.ts';

export { decisions } from './fake-runtime-api.ts';
export type {
  FakeDecision,
  FakeHealthState,
  FakeOutage,
  FakePage,
  FakeRuntime,
  FakeRuntimeOptions,
  GuardCall,
  NavigationCall,
  PageCall,
  SlotCall,
} from './fake-runtime-api.ts';

export type { FakeAttestation } from './fake-runtime-attest.ts';
export { resolveInstalledPanel } from './fake-runtime-panels.ts';
export type { FakeInstalledPanel, FakePanel } from './fake-runtime-panels.ts';
export { createTestSigningAuthority, testInstallationIndex } from './fake-runtime-signing.ts';
export type {
  TestIndexOptions,
  TestSigningAuthority,
  TestSigningOptions,
} from './fake-runtime-signing.ts';
export { responseMacHeaders, verifySignature } from './fake-runtime-auth.ts';
export type { RecordedRequest } from './fake-runtime-auth.ts';

// The storage adapter conformance suite (ADR-0011) shares this test-only entry point.
export { describeStorageAdapter } from './storage/conformance.ts';
export type { ConformanceTestApi, StorageAdapterHarness } from './storage/conformance.ts';

// Manual SDK deadlines (docs/testing.md, "How we test timing"). `useManualDeadlines()` makes every
// deadline the SDK measures (guard and runtime-call deadlines, the warm-up bound, health and
// resource/action timeouts) expire only when the test calls `advance(ms)` on the returned clock,
// so a host's timeout tests hold under any machine load. `useRealDeadlines()` restores the system
// clock. Test-only: production code never imports this entry point, and wire timestamps
// (request signing) always use real time.
export { installManualDeadlines as useManualDeadlines, useRealDeadlines } from './test-clock.ts';
export type { ManualClock } from './test-clock.ts';

/** Replay window: twice the clock skew, as in the runtime. */
const NONCE_TTL_MS = 60_000;

type OutcomeDecision = Exclude<FakeDecision, { readonly status: number }>;

function outcomeFor(
  decision: OutcomeDecision,
  generation: number,
  traceId: string,
): EvaluationOutcome {
  const common = { generation, traceId };
  if (decision.outcome === 'allowed') return { outcome: 'allowed', reasons: [], ...common };
  if (decision.outcome === 'denied') {
    const [first, ...rest] = decision.reasons;
    if (!first) throw new TypeError('a denied decision needs at least one reason');
    return { outcome: 'denied', reasons: [first, ...rest], ...common };
  }
  return {
    outcome: 'unavailable',
    unavailable: {
      kind: decision.kind,
      ...(decision.feature === undefined ? {} : { feature: decision.feature }),
    },
    reasons: [],
    ...common,
  };
}

const send = (
  response: ServerResponse,
  status: number,
  body: unknown,
  mac: { request: RecordedRequest; keyId: string; secret: Uint8Array } | undefined,
  extra: Readonly<Record<string, string>> = {},
): void => {
  const bytes = body instanceof Uint8Array ? Buffer.from(body) : bodyBytes(body);
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extra };
  if (mac)
    Object.assign(headers, responseMacHeaders(mac.request, mac.keyId, mac.secret, status, bytes));
  response.writeHead(status, headers);
  response.end(bytes);
};

/** Starts a fake runtime on 127.0.0.1 with an ephemeral port. */
export async function startFakeRuntime(options: FakeRuntimeOptions = {}): Promise<FakeRuntime> {
  const keyId = options.keyId ?? 'test-1';
  const secretBytes = decodeSecret(options.secret);
  const keys: Readonly<Record<string, Uint8Array>> = { [keyId]: secretBytes };
  const generation = options.generation ?? 1;
  const impostorSecret = Uint8Array.from(randomBytes(32));
  const attestationKey = deriveAttestationKey(secretBytes);
  const attestation = () => defaultAttestation(options.appId, options.environment);
  const seenNonces = new Map<string, number>();
  const sockets = new Set<Socket>();

  const defaults = {
    decide: (): FakeDecision => decisions.allowed(),
    panels: (): readonly FakePanel[] => [],
    pages: (): readonly FakePage[] => [],
  };
  const runtime = {
    url: '',
    keyId,
    secret: Buffer.from(secretBytes).toString('hex'),
    config: { url: '', keyId, secret: '' },
    calls: [] as GuardCall[],
    slotCalls: [] as SlotCall[],
    pageCalls: [] as (PageCall | NavigationCall)[],
    pages: defaults.pages as FakeRuntime['pages'],
    requests: [] as RecordedRequest[],
    decide: defaults.decide as FakeRuntime['decide'],
    panels: defaults.panels as FakeRuntime['panels'],
    impostor: false,
    generation,
    health: {} as FakeHealthState,
    installationIndex: undefined as FakeRuntime['installationIndex'],
    outage: false as FakeRuntime['outage'],
    attestation: attestation(),
    reset() {
      runtime.calls.length = 0;
      runtime.slotCalls.length = 0;
      runtime.pageCalls.length = 0;
      runtime.pages = defaults.pages;
      runtime.requests.length = 0;
      runtime.decide = defaults.decide;
      runtime.panels = defaults.panels;
      runtime.impostor = false;
      runtime.generation = generation;
      runtime.health = {};
      runtime.installationIndex = undefined;
      runtime.outage = false;
      runtime.attestation = attestation();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  /** Records a nonce once; `false` for a replay. Expired entries are dropped first. */
  const freshNonce = (nonce: string, now: number): boolean => {
    for (const [seen, at] of seenNonces) if (now - at > NONCE_TTL_MS) seenNonces.delete(seen);
    if (seenNonces.has(nonce)) return false;
    seenNonces.set(nonce, now);
    return true;
  };

  const answer = async (request: RecordedRequest, response: ServerResponse): Promise<void> => {
    const route = `${request.method} ${request.path}`;
    if (route === 'GET /v1/health') {
      // Unauthenticated and never MACed, like the runtime's.
      const { mode, state, notAfter } = runtime.health;
      const health =
        state === 'unknown'
          ? {
              status: 'ok',
              protocol: PROTOCOL_VERSION,
              installationState: 'unknown',
              runtimeVersion: '0.0.0',
              ...(mode === undefined ? {} : { mode }),
              state,
            }
          : {
              status: 'ok',
              protocol: PROTOCOL_VERSION,
              installationState: 'known',
              generation: runtime.generation,
              runtimeVersion: '0.0.0',
              ...(mode === undefined ? {} : { mode }),
              ...(state === undefined ? {} : { state }),
              ...(notAfter === undefined ? {} : { notAfter }),
            };
      validateValue('runtime-health', health);
      send(response, 200, health, undefined);
      return;
    }
    const known =
      route === 'POST /v1/evaluate-guard' ||
      route === 'POST /v1/resolve-slot' ||
      route === 'POST /v1/resolve-page' ||
      route === 'POST /v1/resolve-navigation' ||
      route === 'GET /v1/installation-index' ||
      route === 'POST /v1/guard-readiness';
    if (!known) {
      send(response, request.path.includes('?') ? 400 : 404, undefined, undefined);
      return;
    }

    // The impostor cannot verify anything: it answers whatever it was asked, MACed under a key
    // the SDK does not hold.
    let mac: { request: RecordedRequest; keyId: string; secret: Uint8Array };
    if (runtime.impostor) {
      mac = { request, keyId, secret: impostorSecret };
    } else {
      const now = Date.now();
      const verified = verifySignature(request, keys, now);
      const nonce = single(request.headers, SIGNED_REQUEST_HEADERS.nonce);
      if (verified === undefined || nonce === undefined || !freshNonce(nonce, now)) {
        send(response, 401, undefined, undefined);
        return;
      }
      mac = { request, keyId: verified, secret: secretBytes };
    }

    if (route === 'GET /v1/installation-index') {
      const index = runtime.installationIndex;
      if (index === undefined) send(response, 404, { error: 'not_found' }, mac);
      else send(response, 200, index, mac);
      return;
    }
    // The runtime's Phase 3 states: no guard runs and no panel resolves.
    const stateKind =
      runtime.health.state === 'expired'
        ? 'snapshot_expired'
        : runtime.health.state === 'unknown'
          ? 'state_unknown'
          : undefined;

    if (route === 'POST /v1/guard-readiness') {
      const key = runtime.impostor ? impostorSecret : attestationKey;
      const ready = readinessAnswer(runtime, key, request.body, stateKind);
      send(response, ready.status, ready.body, mac);
      return;
    }

    if (route === 'POST /v1/evaluate-guard') {
      let envelope;
      try {
        envelope = parseDocument('guard-envelope', request.body);
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        send(response, 400, { error: 'invalid_document' }, mac);
        return;
      }
      const call: GuardCall = {
        hook: envelope.hook,
        hookVersion: envelope.hookVersion,
        context: envelope.context,
        input: envelope.input,
      };
      runtime.calls.push(call);
      const decision: FakeDecision = runtime.impostor
        ? decisions.allowed()
        : stateKind
          ? { outcome: 'unavailable', kind: stateKind }
          : await runtime.decide(call);
      if (decision.delayMs) await new Promise((resolve) => setTimeout(resolve, decision.delayMs));
      if ('status' in decision) {
        send(response, decision.status, { error: decision.error ?? 'unavailable' }, mac);
        return;
      }
      const outcome = outcomeFor(
        decision,
        stateKind === 'state_unknown' ? 0 : runtime.generation,
        envelope.context.traceId,
      );
      validateValue('evaluation-outcome', outcome);
      const skip = runtime.impostor || stateKind !== undefined;
      const receipt = receiptHeaders(
        runtime,
        attestationKey,
        skip,
        envelope,
        request.body,
        outcome,
      );
      send(response, 200, outcome, mac, receipt);
      return;
    }

    if (route === 'POST /v1/resolve-page' || route === 'POST /v1/resolve-navigation') {
      const isPage = route === 'POST /v1/resolve-page';
      let call: PageCall | NavigationCall;
      let pageCall: PageCall | undefined;
      try {
        if (isPage) {
          pageCall = parseDocument('page-request', request.body);
          call = pageCall;
        } else {
          call = parseDocument('navigation-request', request.body);
        }
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        send(response, 400, { error: 'invalid_document' }, mac);
        return;
      }
      runtime.pageCalls.push(call);
      const pages = stateKind ? [] : await runtime.pages(call);
      const reported = stateKind === 'state_unknown' ? 0 : runtime.generation;
      if (pageCall) {
        const { slug, pageContext } = pageCall;
        const found = pages.find((page) => page.slug === slug);
        const panel =
          found === undefined
            ? null
            : 'data' in found.panel
              ? found.panel
              : resolveInstalledPanel(found.panel, pageContext);
        const resolution: PageResolution = {
          generation: reported,
          traceId: call.context.traceId,
          ...(found && panel
            ? {
                page: {
                  slug: found.slug,
                  title: found.title,
                  ...(found.navigation ? { navigation: found.navigation } : {}),
                  ...(found.audience ? { audience: found.audience } : {}),
                  ...fakePagePlace(pages, found),
                  panel,
                },
              }
            : {}),
        };
        validateValue('page-resolution', resolution);
        send(response, 200, resolution, mac);
        return;
      }
      const entries = pages
        .flatMap((page) =>
          page.navigation
            ? [
                {
                  feature: page.panel.feature,
                  page: page.panel.panelId,
                  slug: page.slug,
                  title: page.title,
                  navigation: page.navigation,
                  ...(page.audience ? { audience: page.audience } : {}),
                },
              ]
            : [],
        )
        .toSorted(
          (a, b) =>
            a.navigation.order - b.navigation.order ||
            a.feature.localeCompare(b.feature) ||
            a.page.localeCompare(b.page),
        );
      const resolution: NavigationResolution = {
        generation: reported,
        traceId: call.context.traceId,
        entries,
      };
      validateValue('navigation-resolution', resolution);
      send(response, 200, resolution, mac);
      return;
    }

    let slotRequest;
    try {
      slotRequest = parseDocument('slot-request', request.body);
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      send(response, 400, { error: 'invalid_document' }, mac);
      return;
    }
    const call: SlotCall = {
      slot: slotRequest.slot,
      slotVersion: slotRequest.slotVersion,
      context: slotRequest.context,
      slotContext: slotRequest.slotContext,
    };
    runtime.slotCalls.push(call);
    const panels = (stateKind ? [] : await runtime.panels(call)).flatMap((panel) => {
      if ('data' in panel) return [panel];
      const resolved = resolveInstalledPanel(panel, call.slotContext);
      return resolved ? [resolved] : [];
    });
    const resolution: SlotResolution = {
      generation: stateKind === 'state_unknown' ? 0 : runtime.generation,
      traceId: slotRequest.context.traceId,
      panels,
    };
    validateValue('slot-resolution', resolution);
    send(response, 200, resolution, mac);
  };

  const server: Server = createServer((incoming: IncomingMessage, response: ServerResponse) => {
    // A stopped runtime: the connection drops before any answer, nothing is recorded.
    if (runtime.outage === 'unreachable') {
      incoming.socket.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const recorded: RecordedRequest = {
        method: incoming.method ?? '',
        path: incoming.url ?? '',
        headers: incoming.headers,
        body: Buffer.concat(chunks),
      };
      runtime.requests.push(recorded);
      // A hung runtime never answers (the SDK's deadline ends the call; close() drops it).
      if (runtime.outage === 'timeout') return;
      if (runtime.outage === 'error') {
        send(response, 502, { error: 'bad_gateway' }, undefined);
        return;
      }
      answer(recorded, response).catch(() => {
        // A bug in a test's `decide`/`panels`: answer like a crashed runtime, unauthenticated.
        if (!response.headersSent) send(response, 500, undefined, undefined);
        else response.destroy();
      });
    });
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // Never keep a test process alive on its own.
  server.unref();
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no TCP address');
  runtime.url = `http://127.0.0.1:${address.port}`;
  runtime.config = { url: runtime.url, keyId, secret: runtime.secret };
  return runtime;
}
