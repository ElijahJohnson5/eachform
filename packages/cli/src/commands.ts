/**
 * The control-plane commands. Each validates its arguments locally, calls the management API
 * (`/api/v1`, `docs/phase3/management.md`), validates the answer as its protocol document and
 * prints a summary (or the JSON with `--json`). Text from the server or from build output is
 * cleaned of control characters before it reaches the terminal.
 */

import { readFileSync } from 'node:fs';

import {
  DOCUMENTS,
  ProtocolError,
  canonicalBytes,
  digestJson,
  parseDocument,
} from '@eachform/protocol';
import type {
  BuildReport,
  BuildStatus,
  DocumentName,
  DocumentTypes,
  InstallationState,
  SignedEnvelope,
} from '@eachform/protocol';
import { SignatureError, parseTrustRoot, verifyEnvelopeValue } from '@eachform/protocol/signature';

import { ApiError, CliError, UsageError, printable } from './errors.ts';
import type { ManagementClient } from './http.ts';
import { buildSourceBundle } from './source-bundle.ts';

/** Output and timing, injected so tests need no real terminal or clock. */
export interface CommandIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  /** Milliseconds, for `--wait` timeouts. */
  readonly now: () => number;
  /** Asks a yes/no question on a terminal; absent when not interactive (then `--yes` is needed). */
  readonly confirm?: (question: string) => Promise<boolean>;
}

export interface CommandContext extends CommandIo {
  readonly client: ManagementClient;
  /** Print the API's JSON instead of a summary. */
  readonly json: boolean;
}

const APP = /^[a-z][a-z0-9-]{0,62}$/u;
const FEATURE = /^[a-z][a-z0-9-]{0,62}$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** Protocol `opaqueId`: printable ASCII without space, 1–128 characters. */
const TENANT = /^[!-~]{1,128}$/u;
const NAME = /^[a-z][a-z0-9_.-]{0,127}$/u;
const TERMINAL_BUILD_STATES = new Set(['succeeded', 'failed', 'cancelled', 'expired']);

export function requireMatch(value: string, pattern: RegExp, what: string): string {
  if (!pattern.test(value)) throw new UsageError(`invalid ${what}: ${printable(value, 100)}`);
  return value;
}

export const check = {
  app: (value: string): string => requireMatch(value, APP, '--app (an app slug)'),
  environment: (value: string): string => requireMatch(value, APP, '--env (an environment name)'),
  feature: (value: string): string => requireMatch(value, FEATURE, 'feature id'),
  digest: (value: string, what = 'digest'): string =>
    requireMatch(value, DIGEST, `${what} (sha256:<64 hex>)`),
  uuid: (value: string, what: string): string => requireMatch(value, UUID, `${what} (a UUID)`),
  tenant: (value: string): string => requireMatch(value, TENANT, 'tenant id'),
  name: (value: string, what: string): string => requireMatch(value, NAME, what),
};

export const segment = (value: string): string => encodeURIComponent(value);

/** Validates an API answer as its protocol document. */
export function expectDocument<N extends DocumentName>(
  name: N,
  value: unknown,
  traceId: string,
): DocumentTypes[N] {
  try {
    return parseDocument(name, canonicalBytes(value));
  } catch (error) {
    const detail = error instanceof ProtocolError ? `${error.stage}: ${error.message}` : 'invalid';
    throw new CliError(
      `unexpected answer from the management API (not a valid ${name}: ${printable(detail, 300)})`,
      { traceId: traceId },
    );
  }
}

export function emitJson(context: CommandContext, value: unknown): void {
  context.stdout(JSON.stringify(value, null, 2));
}

/** Reads a local file of at most `max` bytes. */
export function readLocal(path: string, max: number, what: string): Uint8Array {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new CliError(`cannot read ${what} ${path}`);
  }
  if (bytes.length > max) throw new CliError(`${what} ${path} is larger than ${max} bytes`);
  return Uint8Array.from(bytes);
}

// --- contracts ------------------------------------------------------------------------------

/** What {@link registerContract} registered. */
export interface ContractRegistered {
  readonly digest: string;
  readonly id: string;
  readonly created: boolean;
  readonly traceId: string;
  readonly catalog?: { readonly digest: string; readonly created: boolean };
  /** The API's registration document (`contract-registration`). */
  readonly registration: unknown;
}

/**
 * Registers a contract bundle (and the catalog derived from it) for `app`/`environment` after
 * checking both locally; the control plane's digests must equal the local ones.
 */
export async function registerContract(
  context: CommandContext,
  contractBytes: Uint8Array,
  app: string,
  environment: string,
  catalogBytes?: Uint8Array,
  what = 'the contract',
): Promise<ContractRegistered> {
  let bundle;
  try {
    bundle = parseDocument('contract-bundle', contractBytes);
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    throw new CliError(`${what} is not a valid contract bundle (${error.stage}): ${error.message}`);
  }
  if (bundle.appId !== app || bundle.environment !== environment) {
    throw new CliError(
      `${what} is for app ${bundle.appId}, environment ${bundle.environment}; this pushes to ${app}/${environment}. Export the contract for that environment`,
    );
  }
  const local = digestJson(bundle);
  const response = await context.client.request(
    'POST',
    `/apps/${segment(app)}/environments/${segment(environment)}/contracts`,
    { body: canonicalBytes(bundle), expect: [200, 201] },
  );
  const registration = expectDocument('contract-registration', response.body, response.traceId);
  if (registration.digest !== local) {
    throw new CliError(
      `the control plane registered digest ${registration.digest}, but the local digest is ${local}`,
      { traceId: response.traceId },
    );
  }
  const catalog =
    catalogBytes === undefined
      ? undefined
      : await pushCatalog(context, catalogBytes, registration.digest, app, environment);
  return {
    digest: registration.digest,
    id: registration.id,
    created: response.status === 201,
    traceId: response.traceId,
    registration,
    ...(catalog === undefined ? {} : { catalog }),
  };
}

export async function contractsPush(
  context: CommandContext,
  file: string,
  app: string,
  environment: string,
  catalog?: string,
): Promise<void> {
  // Checked before anything is sent: a bad catalog file registers nothing.
  const catalogBytes = catalog === undefined ? undefined : readCatalog(catalog, app, environment);
  const bytes = readLocal(file, DOCUMENTS['contract-bundle'].maxBytes, 'the contract');
  const registered = await registerContract(context, bytes, app, environment, catalogBytes, file);
  if (context.json) {
    return emitJson(
      context,
      registered.catalog === undefined
        ? registered.registration
        : { ...Object(registered.registration), catalog: registered.catalog },
    );
  }
  context.stdout(
    `${registered.created ? 'registered' : 'already registered'} contract ${registered.digest}`,
  );
  if (registered.catalog !== undefined) {
    context.stdout(
      `${registered.catalog.created ? 'registered' : 'already registered'} capability catalog ${registered.catalog.digest}`,
    );
  }
  context.stdout(`  id: ${registered.id}`);
  context.stdout(
    `  activate it with: eachform contracts activate ${registered.digest} --app ${app} --env ${environment}`,
  );
}

/** Reads and checks a capability catalog for `app`/`environment`; returns its canonical bytes. */
export function readCatalog(path: string, app: string, environment: string): Uint8Array {
  const bytes = readLocal(path, DOCUMENTS['capability-catalog'].maxBytes, 'the capability catalog');
  let catalog;
  try {
    catalog = parseDocument('capability-catalog', bytes);
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    throw new CliError(
      `${path} is not a valid capability catalog (${error.stage}): ${error.message}`,
    );
  }
  if (catalog.appId !== app || catalog.environment !== environment) {
    throw new CliError(
      `${path} is for app ${catalog.appId}, environment ${catalog.environment}; this pushes to ${app}/${environment}`,
    );
  }
  return canonicalBytes(catalog);
}

/** Registers a capability catalog derived from the contract just registered (ADR-0027). */
async function pushCatalog(
  context: CommandContext,
  bytes: Uint8Array,
  contract: string,
  app: string,
  environment: string,
): Promise<{ digest: string; created: boolean }> {
  const catalog = parseDocument('capability-catalog', bytes);
  if (catalog.contract !== contract) {
    throw new CliError(
      `the catalog was derived from contract ${catalog.contract}, not the pushed ${contract}; export both again`,
    );
  }
  const local = digestJson(catalog);
  const response = await context.client.request(
    'POST',
    `/apps/${segment(app)}/environments/${segment(environment)}/catalogs`,
    { body: bytes, expect: [200, 201] },
  );
  const digest: unknown =
    typeof response.body === 'object' && response.body !== null
      ? Reflect.get(response.body, 'digest')
      : undefined;
  if (digest !== local) {
    throw new CliError(
      `the control plane registered catalog digest ${String(digest)}, but the file's digest is ${local}`,
      { traceId: response.traceId },
    );
  }
  return { digest: local, created: response.status === 201 };
}

export async function contractsActivate(
  context: CommandContext,
  digest: string,
  app: string,
  environment: string,
): Promise<void> {
  const response = await context.client.request(
    'POST',
    // A validated digest (`sha256:<hex>`) is a valid path segment as is.
    `/apps/${segment(app)}/environments/${segment(environment)}/contracts/${digest}/activate`,
    { expect: [204] },
  );
  if (context.json) return emitJson(context, { activated: digest, traceId: response.traceId });
  context.stdout(`activated contract ${digest} for ${app}/${environment}`);
}

// --- features -------------------------------------------------------------------------------

export async function featurePush(
  context: CommandContext,
  directory: string,
  app: string,
  feature: string | undefined,
): Promise<void> {
  const built = buildSourceBundle(directory, feature);
  const id = built.bundle.feature;
  const response = await context.client.request(
    'POST',
    `/apps/${segment(app)}/features/${segment(id)}/drafts`,
    { body: built.bytes, expect: [200, 201] },
  );
  const draft = expectDocument('draft-created', response.body, response.traceId);
  if (draft.sourceDigest !== built.sourceDigest) {
    throw new CliError(
      `the control plane recorded source digest ${draft.sourceDigest}, but the local bundle's is ${built.sourceDigest}`,
      { traceId: response.traceId },
    );
  }
  if (context.json)
    return emitJson(context, { feature: id, ...draft, created: response.status === 201 });
  context.stdout(
    response.status === 201
      ? `pushed ${id} revision ${draft.revision}`
      : `unchanged: ${id} revision ${draft.revision} has the same source`,
  );
  context.stdout(`  source: ${draft.sourceDigest}`);
  context.stdout(`  files: ${Object.keys(built.bundle.files).length}`);
  if (built.skipped.length > 0) {
    const shown = built.skipped.slice(0, 12).join(', ');
    const more = built.skipped.length > 12 ? `, … (${built.skipped.length - 12} more)` : '';
    context.stderr(`note: not packed (off the source layout): ${shown}${more}`);
  }
  context.stdout(
    `  build it with: eachform build start --app ${app} --feature ${id} --revision ${draft.revision} --env <env> --wait`,
  );
}

// --- builds ---------------------------------------------------------------------------------

function printReport(context: CommandContext, report: BuildReport): void {
  context.stdout(
    `  stages: ${report.stages.map((stage) => `${stage.name} ${stage.outcome} (${stage.durationMs} ms)`).join(', ') || 'none'}`,
  );
  if (report.diagnostics.length > 0) {
    context.stdout('  diagnostics:');
    for (const diagnostic of report.diagnostics) {
      const where = diagnostic.file
        ? `${diagnostic.file}${diagnostic.line === undefined ? '' : `:${diagnostic.line}`}${diagnostic.column === undefined ? '' : `:${diagnostic.column}`} `
        : '';
      context.stdout(
        `    ${diagnostic.severity} ${printable(where)}${printable(diagnostic.code, 80)}: ${printable(diagnostic.message)}`,
      );
    }
  }
  const failed = report.tests.filter((test) => test.outcome === 'failed');
  context.stdout(`  tests: ${report.tests.length - failed.length} passed, ${failed.length} failed`);
  for (const test of failed) {
    const detail =
      test.expected === undefined && test.actual === undefined
        ? ''
        : ` (expected ${printable(JSON.stringify(test.expected ?? null), 200)}, actual ${printable(JSON.stringify(test.actual ?? null), 200)})`;
    context.stdout(`    failed: ${printable(test.name, 128)}${detail}`);
  }
  context.stdout(
    `  reproducible: ${report.reproducible === null ? 'not checked' : String(report.reproducible)}`,
  );
}

export function printBuild(context: CommandContext, status: BuildStatus): void {
  context.stdout(`build ${status.id}: ${status.state} (attempts: ${status.attempts})`);
  if (status.report) printReport(context, status.report);
  if (status.artifactDigest) context.stdout(`  artifact: ${status.artifactDigest}`);
}

export async function fetchBuild(context: CommandContext, id: string): Promise<BuildStatus> {
  const response = await context.client.request('GET', `/builds/${segment(id)}`, { expect: [200] });
  return expectDocument('build-status', response.body, response.traceId);
}

/** Polls a build until it ends (or the timeout passes), reporting each state change. */
export async function waitForBuild(
  context: CommandContext,
  id: string,
  timeoutSeconds: number,
  intervalMs: number,
): Promise<BuildStatus> {
  const deadline = context.now() + timeoutSeconds * 1000;
  let last = '';
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- polling is sequential by nature
    const status = await fetchBuild(context, id);
    if (status.state !== last && !context.json) {
      context.stderr(`build ${id}: ${status.state}`);
      last = status.state;
    }
    if (TERMINAL_BUILD_STATES.has(status.state)) return status;
    if (context.now() >= deadline) {
      throw new CliError(
        `build ${id} is still ${status.state} after ${timeoutSeconds} s; check again with: eachform status ${id} --wait`,
      );
    }
    // oxlint-disable-next-line no-await-in-loop -- see above
    await context.sleep(intervalMs);
  }
}

/** Prints a build and fails (exit 1) unless it succeeded or, without waiting, is still going. */
function finishBuild(context: CommandContext, status: BuildStatus, waited: boolean): void {
  if (context.json) emitJson(context, status);
  else printBuild(context, status);
  const done = TERMINAL_BUILD_STATES.has(status.state);
  if (status.state !== 'succeeded' && (done || waited)) {
    throw new CliError(`build ${status.id} ${status.state}`);
  }
  if (status.state === 'succeeded' && status.artifactDigest && !context.json) {
    context.stdout(
      `  approve it with: eachform release approve ${status.id} --digest ${status.artifactDigest}`,
    );
  }
}

export interface WaitOptions {
  readonly wait: boolean;
  readonly timeoutSeconds: number;
  readonly intervalMs: number;
}

export async function buildStart(
  context: CommandContext,
  args: {
    readonly app: string;
    readonly feature: string;
    readonly revision: number;
    readonly environment: string;
  },
  wait: WaitOptions,
): Promise<void> {
  const response = await context.client.request(
    'POST',
    `/apps/${segment(args.app)}/features/${segment(args.feature)}/drafts/${args.revision}/builds`,
    {
      body: canonicalBytes({ environment: args.environment }),
      expect: [200, 201],
    },
  );
  const created = expectDocument('build-created', response.body, response.traceId);
  if (!wait.wait) {
    if (context.json) return emitJson(context, created);
    context.stdout(
      `${response.status === 201 ? 'queued' : 'existing'} build ${created.buildRunId}: ${created.state}`,
    );
    context.stdout(`  follow it with: eachform build status ${created.buildRunId} --wait`);
    return;
  }
  if (!context.json) context.stderr(`build ${created.buildRunId} started`);
  const status = await waitForBuild(
    context,
    created.buildRunId,
    wait.timeoutSeconds,
    wait.intervalMs,
  );
  finishBuild(context, status, true);
}

export async function buildStatus(
  context: CommandContext,
  id: string,
  wait: WaitOptions,
): Promise<void> {
  const status = wait.wait
    ? await waitForBuild(context, id, wait.timeoutSeconds, wait.intervalMs)
    : await fetchBuild(context, id);
  finishBuild(context, status, wait.wait);
}

// --- releases -------------------------------------------------------------------------------

/**
 * A refused approval (409) as `refused: <message> (<code>)`: the provider evidence gate
 * (ADR-0026) says what is missing and what to do, and scripts can tell the codes apart.
 */
export function approvalRefusal(error: unknown): never {
  if (error instanceof ApiError && error.status === 409) {
    const code = error.serverCode === undefined ? '' : ` (${error.serverCode})`;
    throw new CliError(`refused: ${error.serverMessage ?? 'the approval was refused'}${code}`, {
      traceId: error.traceId,
    });
  }
  throw error;
}

export async function releaseApprove(
  context: CommandContext,
  buildId: string,
  digest: string,
  trustRootFile: string | undefined,
  evidence: readonly string[] = [],
): Promise<void> {
  const trust =
    trustRootFile === undefined
      ? undefined
      : (() => {
          try {
            return parseTrustRoot(readLocal(trustRootFile, 64 * 1024, 'the trust root'));
          } catch (error) {
            if (error instanceof CliError) throw error;
            throw new CliError(`${trustRootFile} is not a valid trust root`);
          }
        })();
  // Approval is bound to the digest: check it against the build before asking to sign.
  const status = await fetchBuild(context, buildId);
  if (status.state !== 'succeeded') {
    throw new CliError(
      `build ${buildId} is ${status.state}; only a succeeded build can be approved`,
    );
  }
  if (status.artifactDigest !== digest) {
    throw new CliError(
      `digest mismatch: build ${buildId} produced ${status.artifactDigest ?? 'no artifact'}, not ${digest}. Nothing was approved`,
    );
  }
  const response = await context.client
    .request('POST', `/builds/${segment(buildId)}/approve`, {
      body: canonicalBytes({
        artifactDigest: digest,
        ...(evidence.length > 0 ? { evidence } : {}),
      }),
      expect: [200, 201],
    })
    .catch(approvalRefusal);
  const envelope: SignedEnvelope = expectDocument(
    'signed-envelope',
    response.body,
    response.traceId,
  );
  if (envelope.payloadType !== 'eachform/artifact' || digestJson(envelope.payload) !== digest) {
    throw new CliError(
      `the control plane returned an envelope that does not sign artifact ${digest}`,
      { traceId: response.traceId },
    );
  }
  let verifiedBy: string | undefined;
  if (trust) {
    try {
      verifiedBy = verifyEnvelopeValue(
        'eachform/artifact',
        envelope,
        trust,
        Math.floor(context.now() / 1000),
      ).rootKeyId;
    } catch (error) {
      const code = error instanceof SignatureError ? error.code : 'invalid';
      throw new CliError(`the approved envelope does not verify under ${trustRootFile}: ${code}`, {
        traceId: response.traceId,
      });
    }
  }
  const envelopeDigest = digestJson(envelope);
  // What was signed: the descriptor, which pins the manifest by its canonical digest (for a
  // declarative bundle, the digest `eachform plan build` printed; ADR-0017).
  const descriptor = expectDocument('artifact-descriptor', envelope.payload, response.traceId);
  if (context.json) {
    return emitJson(context, {
      artifactDigest: digest,
      manifestDigest: descriptor.manifest.digest,
      envelopeDigest,
      envelope,
    });
  }
  context.stdout(`approved artifact ${digest}`);
  context.stdout(
    `  ${descriptor.feature} ${descriptor.version}, manifest ${descriptor.manifest.digest}`,
  );
  context.stdout(`  signed envelope: ${envelopeDigest}`);
  context.stdout(`  signed by key: ${envelope.signature.keyId}`);
  if (verifiedBy) context.stdout(`  verified under root: ${verifiedBy}`);
}

// --- installations --------------------------------------------------------------------------

export function printInstallation(context: CommandContext, state: InstallationState): void {
  const by =
    state.turnedOffBy === 'tenant'
      ? ' (turned off by the tenant in Studio)'
      : state.turnedOffBy === 'provider'
        ? ' (turned off by the provider)'
        : '';
  context.stdout(`${state.tenant} ${state.feature}: ${state.state}${by}`);
  context.stdout(`  desired: ${state.artifact} (${state.version})`);
  context.stdout(`  grants: ${state.grants.join(', ') || 'none'}`);
  context.stdout(`  collections: ${state.collections.join(', ') || 'none'}`);
  const operations = Object.entries(state.collectionOperations ?? {});
  context.stdout(
    `  record operations: ${operations.map(([collection, ops]) => `${collection} (${(ops ?? []).join(', ')})`).join('; ') || 'none'}`,
  );
  context.stdout(`  rollback target: ${state.previousArtifact ?? 'none'}`);
  const { observed } = state;
  context.stdout(
    observed.generation === null
      ? '  observed: not acknowledged by a runtime yet'
      : `  observed: generation ${observed.generation}, ${observed.artifact ?? 'nothing installed'}${observed.at ? ` at ${observed.at}` : ''}${observed.artifact === state.artifact ? '' : ' (not in sync yet)'}`,
  );
}

/** Sorted and without duplicates (the API wants canonical lists). */
export function unique(values: readonly string[]): string[] {
  return [...new Set(values)].toSorted();
}

export function installationPath(
  app: string,
  environment: string,
  tenant: string,
  feature: string,
): string {
  return `/apps/${segment(app)}/environments/${segment(environment)}/installations/${segment(tenant)}/${segment(feature)}`;
}

export interface InstallArgs {
  readonly app: string;
  readonly environment: string;
  readonly tenant: string;
  readonly feature: string;
}

export async function install(
  context: CommandContext,
  target: InstallArgs,
  artifact: string,
  grants: readonly string[],
  collections: readonly string[],
  collectionOperations: Readonly<Record<string, readonly string[]>> = {},
): Promise<void> {
  const response = await context.client.request(
    'PUT',
    installationPath(target.app, target.environment, target.tenant, target.feature),
    {
      body: canonicalBytes({
        artifactDigest: artifact,
        grants: unique(grants),
        collections: unique(collections),
        ...(Object.keys(collectionOperations).length > 0 ? { collectionOperations } : {}),
      }),
      expect: [200, 201],
    },
  );
  const state = expectDocument('installation-state', response.body, response.traceId);
  if (context.json) return emitJson(context, state);
  printInstallation(context, state);
}

export async function changeInstallation(
  context: CommandContext,
  action: 'disable' | 'rollback',
  target: InstallArgs,
  reason: string,
): Promise<void> {
  const response = await context.client.request(
    'POST',
    `${installationPath(target.app, target.environment, target.tenant, target.feature)}/${action}`,
    { body: canonicalBytes({ reason }), expect: [200] },
  );
  const state = expectDocument('installation-state', response.body, response.traceId);
  if (context.json) return emitJson(context, state);
  printInstallation(context, state);
}

/**
 * `GET …/installations`: desired vs observed state for every installation of an environment.
 * The response is `{ installations: installation-state[] }`.
 */
export async function fetchInstallations(
  context: CommandContext,
  app: string,
  environment: string,
): Promise<InstallationState[]> {
  let response;
  try {
    response = await context.client.request(
      'GET',
      `/apps/${segment(app)}/environments/${segment(environment)}/installations`,
      { expect: [200] },
    );
  } catch (error) {
    // Without the route, the request falls through to the management app's web fallback: 404
    // `{"message":"Not Found"}` (the same body the API gives an unknown app or environment), 405,
    // or 500 when the app has no APP_KEY. Name both causes instead of a bare status.
    if (error instanceof ApiError && [404, 405, 500].includes(error.status)) {
      throw new CliError(
        `could not list installations: the management API at ${context.client.baseUrl} answered HTTP ${error.status} to GET …/apps/${app}/environments/${environment}/installations. Check the app and environment; if they are right, this control plane does not have that route yet (the management UI's installations page shows the same data)`,
        { traceId: error.traceId },
      );
    }
    throw error;
  }
  const body = response.body;
  const items: unknown =
    typeof body === 'object' && body !== null ? Reflect.get(body, 'installations') : undefined;
  if (!Array.isArray(items)) {
    throw new CliError(`unexpected answer from the management API (no installations list)`, {
      traceId: response.traceId,
    });
  }
  return items.map((item) => expectDocument('installation-state', item, response.traceId));
}

/** Whether the runtime has caught up with the desired state. */
export function inSync(state: InstallationState): boolean {
  return state.state === 'enabled'
    ? state.observed.artifact === state.artifact
    : state.observed.generation !== null && state.observed.artifact === null;
}

export async function installationsList(
  context: CommandContext,
  app: string,
  environment: string,
): Promise<void> {
  const states = await fetchInstallations(context, app, environment);
  if (context.json) return emitJson(context, { installations: states });
  if (states.length === 0) {
    context.stdout(`no installations in ${app}/${environment}`);
    return;
  }
  context.stdout('TENANT  FEATURE  DESIRED  ARTIFACT  VERSION  OBSERVED  IN SYNC');
  for (const state of states) {
    const observed =
      state.observed.generation === null
        ? 'none'
        : `g${state.observed.generation} ${state.observed.artifact ?? '-'}`;
    context.stdout(
      [
        state.tenant,
        state.feature,
        state.state,
        state.artifact,
        state.version,
        observed,
        inSync(state) ? 'yes' : 'no',
      ].join('  '),
    );
  }
}
