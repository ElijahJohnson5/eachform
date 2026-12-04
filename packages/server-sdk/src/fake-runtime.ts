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

import { createPrivateKey, randomBytes, sign as nodeSign } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import {
  DEFAULT_QUERY_LIMIT,
  MAX_CERTIFICATE_LIFETIME_DAYS,
  PROTOCOL_VERSION,
  ProtocolError,
  base64urlDecode,
  canonicalize,
  digestJson,
  formatUtcSeconds,
  nowUnixSeconds,
  parseDocument,
  parseUtcSeconds,
  validateValue,
} from '@eachform/protocol';
import type {
  CollectionDefinition,
  DenialReason,
  EvaluationOutcome,
  FeatureStorage,
  HostContext,
  InstallationIndex,
  KeyCertificate,
  NavigationResolution,
  PageAudience,
  PageResolution,
  ResolvedAction,
  ResolvedForm,
  ResolvedPanel,
  ResolvedRecord,
  SignedEnvelope,
  SigningKey,
  SlotResolution,
  TrustRoot,
  UiNode,
  UiTree,
  UnavailableKind,
} from '@eachform/protocol';
import {
  SIGNATURE_ALG,
  certify,
  generateSigningKey,
  signEnvelope,
} from '@eachform/protocol/signature';
import type { Signer } from '@eachform/protocol/signature';
import {
  SIGNED_REQUEST_HEADERS,
  SIGNED_RESPONSE_HEADERS,
  bodySha256Hex,
  deriveResponseKey,
  isTimestampFresh,
  parseTimestamp,
  responseSigningString,
  signResponse,
  signingString,
  verify,
} from '@eachform/protocol/signing';

import { fakeSteps } from './fake-runtime-steps.ts';

/**
 * A feature panel as installed: what the runtime loads from a bundle, before it resolves the
 * panel for one slot call.
 */
export interface FakeInstalledPanel {
  readonly feature: string;
  readonly panelId: string;
  readonly tree: UiTree;
  /** The feature's storage (manifest `storage`): needed when the tree reads or writes records. */
  readonly storage?: FeatureStorage;
  /**
   * Collections the tenant's installation grants (`local-installation-config` `collections`).
   * As in the runtime, absent means none: a panel that reads or saves an ungranted collection
   * is withheld.
   */
  readonly grantedCollections?: readonly string[];
  /**
   * Record operations the installation grants per collection (`collectionOperations`). As in
   * the runtime, a panel that performs an operation on a collection with `access` that is not
   * listed here is withheld; absent means none.
   */
  readonly collectionOperations?: Readonly<Record<string, readonly string[]>>;
  /** Contract version of each action the tree triggers. Default `1.0.0`. */
  readonly actionVersions?: Readonly<Record<string, string>>;
}

/**
 * A panel the fake serves: a canonical `slot-resolution` panel exactly as given (it has `data`),
 * or an installed panel it resolves per call ({@link resolveInstalledPanel}).
 */
export type FakePanel = ResolvedPanel | FakeInstalledPanel;

const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `{ [name]: value }` when `value` has members, else nothing (omitted when empty). */
function nonEmpty<T extends object>(name: string, value: T): Record<string, T> {
  return Object.keys(value).length > 0 ? { [name]: value } : {};
}

/** A substituted query or create value: a string (at most 500 code points), number or boolean. */
function scalarValue(value: unknown): string | number | boolean | undefined {
  // oxlint-disable-next-line typescript/no-misused-spread -- code points on purpose
  if (typeof value === 'string') return [...value].length <= 500 ? value : undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return typeof value === 'boolean' ? value : undefined;
}

/** `slot.*` bindings and literals substituted into scalars, or `undefined` if one is not. */
function scalars(
  expressions: Readonly<Record<string, unknown>> | undefined,
  slotContext: Readonly<Record<string, unknown>>,
): Record<string, string | number | boolean> | undefined {
  const out: Record<string, string | number | boolean> = {};
  for (const [field, expression] of Object.entries(expressions ?? {})) {
    const value = scalarValue(slotValue(expression, slotContext));
    if (value === undefined) return undefined;
    out[field] = value;
  }
  return out;
}

/** A `slot.*` binding looked up in the slot context: own members only, missing gives `null`. */
function slotValue(expression: unknown, slotContext: Readonly<Record<string, unknown>>): unknown {
  if (!isRecord(expression)) return expression;
  const path: unknown = isRecord(expression) ? expression['bind'] : undefined;
  if (typeof path !== 'string' || !path.startsWith('slot.')) return null;
  let current: unknown = slotContext;
  for (const segment of path.slice('slot.'.length).split('.')) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      return null;
    }
    current = current[segment];
  }
  return current ?? null;
}

/** The forms and buttons of a tree, in document order. */
function triggers(node: UiNode, out: UiNode[] = []): UiNode[] {
  if (node.type === 'form' || node.type === 'button') out.push(node);
  if (node.type === 'form') return out;
  else if (node.type === 'stack') for (const child of node.children) triggers(child, out);
  else if (node.type === 'when') {
    triggers(node.then, out);
    if (node.else) triggers(node.else, out);
  } else if (node.type === 'list') triggers(node.item, out);
  return out;
}

/**
 * Resolves an installed panel for one slot context the way the runtime does
 * (`protocol/README.md`, "Slot resolutions"), or returns `null` when the runtime would withhold
 * it (a record id that does not substitute to a record id, or a collection the installation does
 * not grant in `grantedCollections`). Members without content are
 * omitted, so a Phase 1 tree resolves to exactly the Phase 1 panel shape.
 *
 * @throws {Error} when the tree names a collection `storage` does not declare (the runtime
 *   refuses such a bundle at load)
 */
export function resolveInstalledPanel(
  panel: FakeInstalledPanel,
  slotContext: Readonly<Record<string, unknown>>,
): ResolvedPanel | null {
  const data: ResolvedPanel['data'] = {};
  const collections: Record<string, CollectionDefinition> = {};
  const reads = new Map<string, ResolvedRecord>();
  // The runtime withholds a panel that uses a collection the installation does not grant, or
  // performs an operation on a collection with `access` that `collectionOperations` omits.
  const use = (collection: string, operation: string): boolean => {
    const declared = panel.storage?.collections[collection];
    if (!declared) throw new Error(`fake panel: collection ${collection} is not in its storage`);
    if (!(panel.grantedCollections ?? []).includes(collection)) return false;
    if (
      declared.access !== undefined &&
      !(panel.collectionOperations?.[collection] ?? []).includes(operation)
    ) {
      return false;
    }
    collections[collection] = declared;
    return true;
  };
  for (const [key, source] of Object.entries(panel.tree.data)) {
    if (source === undefined) continue;
    if ('resource' in source) {
      const input = Object.fromEntries(
        Object.entries(source.input).map(([field, value]) => [
          field,
          slotValue(value, slotContext),
        ]),
      );
      data[key] = { resource: source.resource, input };
      continue;
    }
    if ('query' in source) {
      const { collection } = source.query;
      if (!use(collection, 'list')) return null;
      const where = scalars(source.query.where, slotContext);
      if (where === undefined) return null;
      data[key] = {
        query: { collection, where, limit: source.query.limit ?? DEFAULT_QUERY_LIMIT },
      };
      continue;
    }
    const { collection } = source.record;
    if (!use(collection, 'read')) return null;
    const id = slotValue(source.record.id, slotContext);
    if (typeof id !== 'string' || !RECORD_ID.test(id)) return null;
    const record = { collection, id };
    data[key] = { record };
    reads.set(canonicalize(source.record), record);
  }
  const forms: Record<string, ResolvedForm> = {};
  const actions: Record<string, ResolvedAction> = {};
  const version = (name: string): ResolvedAction => ({
    version: panel.actionVersions?.[name] ?? '1.0.0',
  });
  for (const node of triggers(panel.tree.root)) {
    if (node.type === 'button') {
      actions[node.action] = version(node.action);
    } else if (node.type === 'form') {
      const { saveRecord, createRecord, thenAction } = node.submit;
      const saved = saveRecord === undefined ? undefined : reads.get(canonicalize(saveRecord));
      if (saved && !use(saved.collection, 'update')) return null;
      let created: ResolvedForm['createRecord'];
      if (createRecord) {
        if (!use(createRecord.collection, 'create')) return null;
        const set = scalars(createRecord.set, slotContext);
        if (set === undefined) return null;
        created = { collection: createRecord.collection, set };
      }
      const steps = node.submit.steps
        ? fakeSteps(panel.tree, node.submit, reads, use, (name) => {
            actions[name] = version(name);
          })
        : undefined;
      if (steps === null) return null;
      forms[node.id] = {
        ...(steps ? { steps } : {}),
        ...(saved ? { saveRecord: saved } : {}),
        ...(created ? { createRecord: created } : {}),
        ...(thenAction ? { thenAction: thenAction.name } : {}),
      };
      if (thenAction) actions[thenAction.name] = version(thenAction.name);
    }
  }
  return {
    feature: panel.feature,
    panelId: panel.panelId,
    tree: panel.tree,
    data,
    ...nonEmpty('collections', collections),
    ...nonEmpty('forms', forms),
    ...nonEmpty('actions', actions),
  };
}

/** A request as the fake received it. */
export interface RecordedRequest {
  readonly method: string;
  /** The request target exactly as sent (path and any query string). */
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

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

/** One verified `evaluate-guard` call: the envelope the SDK sent. */
export interface GuardCall {
  readonly hook: string;
  readonly hookVersion: string;
  /** The trusted context the SDK built from the host's session (tenant, actor, app, trace). */
  readonly context: HostContext;
  readonly input: unknown;
}

/** One verified `resolve-page` call. */
export interface PageCall {
  readonly surface: string;
  readonly surfaceVersion: string;
  readonly slug: string;
  readonly context: HostContext;
  readonly pageContext: Readonly<Record<string, unknown>>;
}

/** One verified `resolve-navigation` call. */
export interface NavigationCall {
  readonly surface: string;
  readonly surfaceVersion: string;
  readonly context: HostContext;
}

/**
 * A page the fake serves (M2 slice 3): metadata plus a panel, canonical or installed (resolved
 * for the call's page context like a slot panel; its `panelId` is the page id).
 */
export interface FakePage {
  readonly slug: string;
  readonly title: string;
  readonly navigation?: { readonly label: string; readonly order: number };
  readonly audience?: PageAudience;
  readonly panel: FakePanel;
}

/** One verified `resolve-slot` call. */
export interface SlotCall {
  readonly slot: string;
  readonly slotVersion: string;
  readonly context: HostContext;
  readonly slotContext: Readonly<Record<string, unknown>>;
}

/**
 * What the fake answers to one guard call. Build them with {@link decisions}.
 *
 * - `allowed`, `denied`, `unavailable`: a `200` `evaluation-outcome`
 * - `status`: the runtime refusing a verified request (`400`, `503`, ...), MACed like the runtime
 * - `delayMs` on any of them: wait before answering (past the SDK's deadline: a timeout)
 */
export type FakeDecision = (
  | { readonly outcome: 'allowed' }
  | { readonly outcome: 'denied'; readonly reasons: readonly DenialReason[] }
  | {
      readonly outcome: 'unavailable';
      readonly kind: UnavailableKind;
      readonly feature?: string;
    }
  | { readonly status: number; readonly error?: string }
) & { readonly delayMs?: number };

/** Builders for {@link FakeDecision}s. */
export const decisions = {
  allowed: (): FakeDecision => ({ outcome: 'allowed' }),
  /** One denial reason from `feature` (default `test-feature`). */
  denied: (
    message: string,
    options: { readonly reasonCode?: string; readonly feature?: string } = {},
  ): FakeDecision => ({
    outcome: 'denied',
    reasons: [
      {
        feature: options.feature ?? 'test-feature',
        ...(options.reasonCode === undefined ? {} : { reasonCode: options.reasonCode }),
        message,
      },
    ],
  }),
  /** The runtime has no valid decision (a guard trapped, timed out, ...). */
  unavailable: (kind: UnavailableKind = 'trap', feature = 'test-feature'): FakeDecision => ({
    outcome: 'unavailable',
    kind,
    feature,
  }),
  /** A non-200 answer to a verified request, e.g. `503 installation_state_unknown`. */
  status: (status: number, error = 'unavailable'): FakeDecision => ({ status, error }),
} as const;

export interface FakeRuntimeOptions {
  /** Key id the fake accepts. Default `test-1`. */
  readonly keyId?: string;
  /** Shared secret (hex or bytes, at least 32 bytes). Default: 32 random bytes. */
  readonly secret?: string | Uint8Array;
  /** Installation generation reported in outcomes and resolutions. Default `1`. */
  readonly generation?: number;
}

/** Phase 3 members of the fake's `GET /v1/health` (all optional, as in the protocol). */
export interface FakeHealthState {
  readonly mode?: 'local' | 'managed';
  /**
   * `expired` or `unknown` also make every guard answer `unavailable` (`snapshot_expired` /
   * `state_unknown`) and every slot resolve to no panels, as the runtime does.
   */
  readonly state?: 'active' | 'expired' | 'unknown';
  /** The active snapshot's lease end (`utcSeconds`). */
  readonly notAfter?: string;
}

/**
 * How a simulated outage looks to the SDK:
 *
 * - `unreachable`: every connection is reset before an answer (a stopped runtime)
 * - `timeout`: requests are accepted but never answered (a hung runtime)
 * - `error`: every request gets a `502` without a response MAC (a proxy with no upstream)
 */
export type FakeOutage = 'unreachable' | 'timeout' | 'error';

/** Root and online test keys that sign installation indexes the SDK accepts under `trustRoot`. */
export interface TestSigningAuthority {
  /** The `trust-root` document to give the SDK (`installationIndex.trustRoot`). */
  readonly trustRoot: TrustRoot;
  /** Signs an index (an `eachform/installation-index` envelope with the online key's certificate). */
  signIndex(index: InstallationIndex): SignedEnvelope;
}

export interface TestSigningOptions {
  /** Default `test-root`. */
  readonly rootKeyId?: string;
  /** Default `test-online`. */
  readonly onlineKeyId?: string;
  /**
   * Online key certificate validity (`utcSeconds`), at most 400 days (ADR-0010). Default: 200
   * days either side of now; with only one bound given, the other is 400 days away from it.
   */
  readonly notBefore?: string;
  readonly notAfter?: string;
  /** Default all three (`artifact`, `snapshot`, `index`). */
  readonly purposes?: KeyCertificate['purposes'];
}

const DAY_SECONDS = 86_400;

function testSeconds(text: string): number {
  const value = parseUtcSeconds(text);
  if (value === undefined) throw new Error(`invalid test certificate time ${text}`);
  return value;
}

function testTime(seconds: number): string {
  const text = formatUtcSeconds(seconds);
  if (text === undefined) throw new Error(`invalid test certificate time ${seconds}`);
  return text;
}

function certificateWindow(options: TestSigningOptions): { notBefore: string; notAfter: string } {
  const span = MAX_CERTIFICATE_LIFETIME_DAYS * DAY_SECONDS;
  const notBefore =
    options.notBefore === undefined
      ? options.notAfter === undefined
        ? nowUnixSeconds() - span / 2
        : testSeconds(options.notAfter) - span
      : testSeconds(options.notBefore);
  const notAfter =
    options.notAfter === undefined ? notBefore + span : testSeconds(options.notAfter);
  return { notBefore: testTime(notBefore), notAfter: testTime(notAfter) };
}

/** A signer over a test key file, without the probe signature `signerFromKeyFile` spends. */
function testSigner(file: SigningKey): Signer {
  const raw = base64urlDecode(file.privateKey);
  const publicKey = base64urlDecode(file.publicKey);
  if (raw === undefined || publicKey === undefined) throw new Error('invalid test key');
  const key = createPrivateKey({
    key: Buffer.from(raw),
    format: 'raw-private',
    asymmetricKeyType: 'slh-dsa-sha2-128s',
  });
  return {
    keyId: file.keyId,
    alg: SIGNATURE_ALG,
    publicKey,
    sign: (message, context) => new Uint8Array(nodeSign(null, message, { key, context })),
  };
}

/**
 * Fresh SLH-DSA test keys: a root, an online key it certifies, and the matching trust root. The
 * keys live in memory only; never use them outside tests. Signing takes a few hundred ms (SLH-DSA
 * signatures are slow by design), so create one authority per test file and sign each index once.
 */
export function createTestSigningAuthority(options: TestSigningOptions = {}): TestSigningAuthority {
  const rootFile = generateSigningKey(options.rootKeyId ?? 'test-root');
  const onlineFile = generateSigningKey(options.onlineKeyId ?? 'test-online');
  const root = testSigner(rootFile);
  const online = testSigner(onlineFile);
  const certificate = certify(
    {
      protocol: 1,
      keyId: online.keyId,
      alg: SIGNATURE_ALG,
      publicKey: onlineFile.publicKey,
      purposes: options.purposes ?? ['artifact', 'snapshot', 'index'],
      ...certificateWindow(options),
      issuer: root.keyId,
    },
    root,
  );
  return {
    trustRoot: {
      protocol: 1,
      roots: [{ keyId: rootFile.keyId, alg: rootFile.alg, publicKey: rootFile.publicKey }],
    },
    signIndex: (index) => signEnvelope('eachform/installation-index', index, online, certificate),
  };
}

export interface TestIndexOptions {
  readonly app: string;
  /** The control plane's environment: id (UUIDv7) and name. */
  readonly environment: { readonly id: string; readonly name: string };
  readonly generation: number;
  /** Tenant to the hooks it has guards on (sorted for you). Default none. */
  readonly tenants?: Readonly<Record<string, readonly string[]>>;
  /** `utcSeconds`. */
  readonly issuedAt: string;
  /** `utcSeconds`, after `issuedAt`. */
  readonly notAfter: string;
  /** The snapshot's object digest. Default: a digest derived from the generation. */
  readonly snapshot?: string;
}

/** An `installation-index` document for tests (validated). */
export function testInstallationIndex(options: TestIndexOptions): InstallationIndex {
  const tenants: InstallationIndex['tenants'] = {};
  for (const [tenant, hooks] of Object.entries(options.tenants ?? {}).toSorted(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const [first, ...rest] = [...new Set(hooks)].toSorted();
    if (first !== undefined) tenants[tenant] = { hooks: [first, ...rest] };
  }
  const index: InstallationIndex = {
    protocol: 1,
    app: options.app,
    environment: { id: options.environment.id, name: options.environment.name },
    generation: options.generation,
    snapshot: options.snapshot ?? digestJson({ testSnapshot: options.generation }),
    issuedAt: options.issuedAt,
    notAfter: options.notAfter,
    tenants,
  };
  validateValue('installation-index', index);
  return index;
}

/** A running fake runtime. Mutate `decide`, `panels` and `impostor` per test. */
export interface FakeRuntime {
  /** Origin to put in `runtime.url`, e.g. `http://127.0.0.1:54321`. */
  readonly url: string;
  readonly keyId: string;
  /** The shared secret as lowercase hex (the `EACHFORM_RUNTIME_KEYS` format). */
  readonly secret: string;
  /** `{ url, keyId, secret }`, ready for `createEachformServer({ runtime })`. */
  readonly config: { readonly url: string; readonly keyId: string; readonly secret: string };
  /** Verified guard calls, oldest first. */
  readonly calls: GuardCall[];
  /** Verified slot calls, oldest first. */
  readonly slotCalls: SlotCall[];
  /** Verified page and navigation calls, oldest first. */
  readonly pageCalls: (PageCall | NavigationCall)[];
  /**
   * The installed pages for each page or navigation call (the call carries the trusted tenant).
   * Default: none. A page call gets the page whose slug matches (or none); a navigation call
   * gets an entry per page with `navigation`, ordered like the runtime.
   */
  pages: (call: PageCall | NavigationCall) => readonly FakePage[] | Promise<readonly FakePage[]>;
  /** Every request received (including unauthenticated ones and health probes). */
  readonly requests: RecordedRequest[];
  /** Answers each guard call. Default: allowed. */
  decide: (call: GuardCall) => FakeDecision | Promise<FakeDecision>;
  /** Generation reported by health, outcomes and resolutions. Default `options.generation`. */
  generation: number;
  /** Phase 3 health members (mode, state, lease end). Default none (a Phase 1/2 runtime). */
  health: FakeHealthState;
  /**
   * What the signed `GET /v1/installation-index` serves with `200`: an envelope (sent as JSON)
   * or exact bytes. `undefined` (default): `404`, like a local-mode runtime.
   */
  installationIndex: SignedEnvelope | Uint8Array | undefined;
  /** Simulates a runtime that is down ({@link FakeOutage}). Default `false`. */
  outage: FakeOutage | false;
  /**
   * Panels for each slot call (also the submit route's re-resolution). Default: none. Installed
   * panels are resolved for the call's slot context; the answer is validated as a protocol
   * `slot-resolution` (schema and semantics), so a panel the real runtime could not send fails
   * the test.
   */
  panels: (call: SlotCall) => readonly FakePanel[] | Promise<readonly FakePanel[]>;
  /**
   * Impostor mode, for negative tests: answer every request with what the SDK hopes to hear
   * (`allowed`, the configured panels) but without the key, so the response MAC is wrong.
   * Something on the runtime's address that is not the runtime; the SDK must fail closed.
   */
  impostor: boolean;
  /**
   * Clears the recorded calls and restores the defaults (allowed, no panels, not impostor, the
   * initial generation, no health state, no index, no outage).
   */
  reset(): void;
  close(): Promise<void>;
}

/** Replay window: twice the clock skew, as in the runtime. */
const NONCE_TTL_MS = 60_000;

function bodyBytes(body: unknown): Buffer {
  return body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8');
}

function decodeSecret(secret: string | Uint8Array | undefined): Uint8Array {
  if (secret === undefined) return Uint8Array.from(randomBytes(32));
  if (typeof secret !== 'string') return Uint8Array.from(secret);
  if (!/^(?:[0-9a-f]{2}){32,}$/.test(secret)) {
    throw new TypeError('fake runtime secret must be lowercase hex of at least 32 bytes');
  }
  return Uint8Array.from(Buffer.from(secret, 'hex'));
}

/** The single value of a header, or `undefined` if it is missing or repeated. */
function single(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Verifies a request's authentication the way the runtime does (steps 1–4 of "Runtime private
 * API"; the nonce check is the caller's): the four headers once each, a known key id, a fresh
 * canonical timestamp, and a constant-time signature check over the path exactly as received (a
 * query string is rejected). Returns the verified key id, or `undefined`.
 */
export function verifySignature(
  request: RecordedRequest,
  keys: Readonly<Record<string, Uint8Array>>,
  now: number = Date.now(),
): string | undefined {
  const keyId = single(request.headers, SIGNED_REQUEST_HEADERS.keyId);
  const timestamp = single(request.headers, SIGNED_REQUEST_HEADERS.timestamp);
  const nonce = single(request.headers, SIGNED_REQUEST_HEADERS.nonce);
  const signature = single(request.headers, SIGNED_REQUEST_HEADERS.signature);
  if (!keyId || !timestamp || !nonce || !signature) return undefined;
  if (!Object.hasOwn(keys, keyId)) return undefined;
  const secret = keys[keyId];
  if (!secret) return undefined;
  try {
    if (!isTimestampFresh(parseTimestamp(timestamp), now)) return undefined;
    const input = signingString(
      request.method,
      request.path,
      timestamp,
      nonce,
      bodySha256Hex(request.body),
    );
    return verify(secret, input, signature) ? keyId : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The response MAC headers the runtime sends with `status` and `body` in answer to `request`,
 * which must have verified under `keyId` / `secret` (`protocol/README.md`, "Signed responses").
 */
export function responseMacHeaders(
  request: RecordedRequest,
  keyId: string,
  secret: Uint8Array,
  status: number,
  body: Uint8Array,
): Record<string, string> {
  const header = (name: string): string => single(request.headers, name) ?? '';
  const input = responseSigningString({
    keyId,
    status,
    method: request.method,
    path: request.path,
    timestamp: header(SIGNED_REQUEST_HEADERS.timestamp),
    nonce: header(SIGNED_REQUEST_HEADERS.nonce),
    requestBodySha256: bodySha256Hex(request.body),
    responseBodySha256: bodySha256Hex(body),
  });
  return {
    [SIGNED_RESPONSE_HEADERS.keyId]: keyId,
    [SIGNED_RESPONSE_HEADERS.signature]: signResponse(deriveResponseKey(secret), input),
  };
}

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

/** Starts a fake runtime on 127.0.0.1 with an ephemeral port. */
export async function startFakeRuntime(options: FakeRuntimeOptions = {}): Promise<FakeRuntime> {
  const keyId = options.keyId ?? 'test-1';
  const secretBytes = decodeSecret(options.secret);
  const keys: Readonly<Record<string, Uint8Array>> = { [keyId]: secretBytes };
  const generation = options.generation ?? 1;
  const impostorSecret = Uint8Array.from(randomBytes(32));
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

  const send = (
    response: ServerResponse,
    status: number,
    body: unknown,
    mac: { request: RecordedRequest; keyId: string; secret: Uint8Array } | undefined,
  ): void => {
    const bytes = body instanceof Uint8Array ? Buffer.from(body) : bodyBytes(body);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (mac)
      Object.assign(headers, responseMacHeaders(mac.request, mac.keyId, mac.secret, status, bytes));
    response.writeHead(status, headers);
    response.end(bytes);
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
      route === 'GET /v1/installation-index';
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
      send(response, 200, outcome, mac);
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
