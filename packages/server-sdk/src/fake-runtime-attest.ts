/**
 * The fake runtime's attestations (ADR-0021), like the runtime's `api/attest.rs`: an evaluation
 * receipt on every `200` guard answer, and `POST /v1/guard-readiness`. The test sets what the
 * fake attests through `runtime.attestation`.
 */

import { randomBytes } from 'node:crypto';

import type { EvaluationOutcome, GuardEnvelope } from '@eachform/protocol';
import { bodySha256Hex } from '@eachform/protocol/signing';

import { ATTESTATION_HEADER, guardSetDigest, sealAttestation } from './attestation.ts';
import type { GuardSetMember } from './attestation.ts';

/** What a fake runtime attests (mutable per test). */
export interface FakeAttestation {
  /** Instance id. Default `rt-` + 32 random hex. */
  instance: string;
  /** Boot id; {@link FakeAttestation.restart} draws a new one. */
  boot: string;
  /** App and environment named in readiness (evaluations name the envelope's). */
  app: string;
  environment: string;
  /** The guard set enforced for a tenant and hook. Default: none (the empty set). */
  guards: (tenant: string, hook: string) => readonly GuardSetMember[];
  /** Lease end, Unix seconds. Default: an hour after start. */
  leaseNotAfter: number;
  /** Whether the kill switch denies the hook. Default `false`. */
  killSwitchDeny: boolean;
  /** Send evaluation receipts. Default `true`. */
  receipts: boolean;
  /** Clock of `issuedAt`, Unix ms. Default `Date.now`. */
  now: () => number;
  /** A restart: a new boot id. */
  restart(): void;
}

const hex = (bytes: number): string => randomBytes(bytes).toString('hex');

/** The defaults: an instance with no guards and an hour of lease. */
export function defaultAttestation(app = 'app', environment = 'development'): FakeAttestation {
  const attestation: FakeAttestation = {
    instance: `rt-${hex(16)}`,
    boot: hex(16),
    app,
    environment,
    guards: () => [],
    leaseNotAfter: Math.floor(Date.now() / 1000) + 3600,
    killSwitchDeny: false,
    receipts: true,
    now: () => Date.now(),
    restart() {
      attestation.boot = hex(16);
    },
  };
  return attestation;
}

interface Subject {
  readonly keyId: string;
  readonly app: string;
  readonly environment: string;
  readonly tenant: string;
  readonly hook: string;
}

function base(
  state: FakeAttestation,
  kind: string,
  subject: Subject,
  generation: number,
): Record<string, unknown> {
  return {
    attestation: 1,
    kind,
    keyId: subject.keyId,
    instance: state.instance,
    boot: state.boot,
    app: subject.app,
    environment: subject.environment,
    tenant: subject.tenant,
    hook: subject.hook,
    generation,
    guardSet: guardSetDigest(state.guards(subject.tenant, subject.hook)),
    leaseNotAfter: state.leaseNotAfter,
    issuedAt: state.now(),
  };
}

/** The runtime fields the attestations read. */
interface Attesting {
  readonly keyId: string;
  readonly generation: number;
  readonly attestation: FakeAttestation;
}

/** The receipt header for one answered evaluation (none when `skip` or receipts are off). */
export function receiptHeaders(
  runtime: Attesting,
  key: Uint8Array,
  skip: boolean,
  envelope: GuardEnvelope,
  body: Uint8Array,
  outcome: EvaluationOutcome,
): Record<string, string> {
  const state = runtime.attestation;
  if (skip || !state.receipts) return {};
  const { appId: app, environment, tenantId: tenant, traceId } = envelope.context;
  const subject = { keyId: runtime.keyId, app, environment, tenant, hook: envelope.hook };
  const token = sealAttestation(key, {
    ...base(state, 'evaluation', subject, outcome.generation),
    request: bodySha256Hex(body),
    traceId,
    outcome: outcome.outcome,
  });
  return { [ATTESTATION_HEADER]: token };
}

/** `POST /v1/guard-readiness`: status and body, as the runtime answers. */
export function readinessAnswer(
  runtime: Attesting,
  key: Uint8Array,
  body: Uint8Array,
  stateKind: 'snapshot_expired' | 'state_unknown' | undefined,
): { readonly status: number; readonly body: unknown } {
  const state = runtime.attestation;
  let request: unknown;
  try {
    request = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return { status: 400, body: { error: 'invalid_request' } };
  }
  if (typeof request !== 'object' || request === null) {
    return { status: 400, body: { error: 'invalid_request' } };
  }
  const field = (name: string): unknown =>
    name in request ? Reflect.get(request, name) : undefined;
  const [tenant, hook, challenge] = [field('tenant'), field('hook'), field('challenge')];
  if (
    typeof tenant !== 'string' ||
    typeof hook !== 'string' ||
    typeof challenge !== 'string' ||
    !/^(?:[0-9a-f]{2}){16,64}$/.test(challenge)
  ) {
    return { status: 400, body: { error: 'invalid_request' } };
  }
  if (stateKind) return { status: 503, body: { error: stateKind } };
  const subject = {
    keyId: runtime.keyId,
    app: state.app,
    environment: state.environment,
    tenant,
    hook,
  };
  const guards = state
    .guards(tenant, hook)
    .map(({ feature, artifact }) => ({ feature, artifact }))
    .toSorted((a, b) =>
      a.feature === b.feature
        ? a.artifact.localeCompare(b.artifact)
        : a.feature.localeCompare(b.feature),
    );
  const token = sealAttestation(key, {
    ...base(state, 'readiness', subject, runtime.generation),
    guards,
    killSwitchDeny: state.killSwitchDeny,
    challenge,
    state: 'active',
  });
  return { status: 200, body: { attestation: token } };
}
