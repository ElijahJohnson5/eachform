// The public shapes of the fake runtime: recorded calls, canned decisions, options and the handle.

import type {
  DenialReason,
  HostContext,
  PageAudience,
  SignedEnvelope,
  UnavailableKind,
} from '@eachform/protocol';

import type { FakeAttestation } from './fake-runtime-attest.ts';
import type { RecordedRequest } from './fake-runtime-auth.ts';
import type { FakePanel } from './fake-runtime-panels.ts';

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
  /** The slug of the page this page belongs under (ADR-0039), among the same tenant's pages. */
  readonly parent?: string;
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
  /** App id and environment named in readiness attestations. Default `app`, `development`. */
  readonly appId?: string;
  readonly environment?: string;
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
  /** What the fake attests (ADR-0021): instance, boot, guard set, lease, kill switch deny. */
  attestation: FakeAttestation;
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
