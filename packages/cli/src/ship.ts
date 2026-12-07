/**
 * `eachform ship [dir] [--to <tenant>…]`: push a feature's source, build it in the environment,
 * wait, show what was built (feature, version, permissions, artifact digest, tenants, and as
 * warnings any panel or page the install would never show for want of a permission or of the
 * records it reads and writes: `--collection` and `--operations`), ask, then
 * approve that digest and install it for the `--to` tenants. One command for what was `feature
 * push`, `build start --wait`, `release approve` and `install` with ids and digests copied between
 * them.
 *
 * Nothing is copied by hand: the digest approved is the one the build reported and the summary
 * showed. `--digest` pins it for CI (the ship stops when the build produced anything else), and
 * `--yes` skips the question; without a terminal and without `--yes` nothing is approved (exit 2).
 * Pushing and building are idempotent, so running it again with unchanged source reuses the build.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BUILT_MANIFEST_PATH,
  SOURCE_MANIFEST_PATH,
  canonicalBytes,
  digestJson,
} from '@eachform/protocol';

import type { Invocation } from './cli-io.ts';
import {
  approvalRefusal,
  check,
  emitJson,
  expectDocument,
  installationPath,
  printBuild,
  segment,
  unique,
  waitForBuild,
} from './commands.ts';
import type { CommandContext } from './commands.ts';
import { confirmed } from './confirm.ts';
import { CliError } from './errors.ts';
import { evidenceFlag } from './evidence-commands.ts';
import { collectionOperations, listFlag, requiredFlag, seconds, stringFlag } from './flags.ts';
import { buildSourceBundle } from './source-bundle.ts';
import { checkInstall, warningLines } from './unreachable-ui.ts';
import type { RecordGrants, UnreachableUi } from './unreachable-ui.ts';

/** What the manifest says, for the summary (the build checks it; this only shows it). */
interface ManifestSummary {
  readonly version: string;
  readonly permissions: readonly string[];
}

function manifestSummary(directory: string): ManifestSummary {
  for (const name of [SOURCE_MANIFEST_PATH, BUILT_MANIFEST_PATH]) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(directory, name), 'utf8'));
      const version: unknown = Reflect.get(Object(parsed), 'version');
      const permissions: unknown = Reflect.get(Object(parsed), 'permissions');
      return {
        version: typeof version === 'string' ? version : '?',
        permissions: Array.isArray(permissions)
          ? permissions.filter((item): item is string => typeof item === 'string')
          : [],
      };
    } catch {
      // Try the other manifest name; the bundle check already required one.
    }
  }
  return { version: '?', permissions: [] };
}

/** Approves `buildId`'s artifact `digest`; checks the signed envelope names that digest. */
async function approve(
  context: CommandContext,
  buildId: string,
  digest: string,
  evidence: readonly string[],
): Promise<string> {
  const response = await context.client
    .request('POST', `/builds/${segment(buildId)}/approve`, {
      body: canonicalBytes({
        artifactDigest: digest,
        ...(evidence.length > 0 ? { evidence } : {}),
      }),
      expect: [200, 201],
    })
    .catch(approvalRefusal);
  const envelope = expectDocument('signed-envelope', response.body, response.traceId);
  if (envelope.payloadType !== 'eachform/artifact' || digestJson(envelope.payload) !== digest) {
    throw new CliError(`the control plane signed something other than artifact ${digest}`, {
      code: 'EF0602',
      traceId: response.traceId,
    });
  }
  return digestJson(envelope);
}

/**
 * The UI the install would never show (DF-1), for a permission or for records (DF-7c), from the
 * control plane. Approving without tenants installs nothing, so only what the feature itself
 * does not request is said then.
 */
async function unreachable(
  context: CommandContext,
  target: {
    readonly app: string;
    readonly environment: string;
    readonly feature: string;
    readonly digest: string;
    readonly grants: readonly string[];
    readonly records: RecordGrants;
    readonly tenants: readonly string[];
  },
): Promise<readonly UnreachableUi[] | undefined> {
  const { app, environment, feature, digest, grants, records, tenants } = target;
  const found = await checkInstall(
    context.client,
    app,
    environment,
    feature,
    digest,
    grants,
    records,
  );
  if (found === undefined || tenants.length > 0) return found;
  return found.filter((warning) => warning.missing.some((m) => m.cause === 'not_requested'));
}

function warningSummary(warnings: readonly UnreachableUi[] | undefined): string[] {
  if (warnings === undefined) {
    return ['  warnings:    not checked (this control plane cannot check what never shows)'];
  }
  if (warnings.length === 0) return [];
  return [
    `  warnings:    ${warnings.length} part(s) will never show (a warning: it still installs)`,
    ...warningLines(warnings, '    ', true),
  ];
}

/** `eachform ship`. */
export async function shipCommand(invocation: Invocation): Promise<void> {
  const { context, values, positionals, project, cwd } = invocation;
  const app = check.app(requiredFlag(values, 'app'));
  const environment = check.environment(requiredFlag(values, 'env'));
  const directory = positionals[0] ?? '.';
  const tenants = unique(listFlag(values, 'to').map((tenant) => check.tenant(tenant)));
  const grants = listFlag(values, 'grant').map((grant) => check.name(grant, '--grant'));
  const collections = listFlag(values, 'collection').map((name) =>
    check.name(name, '--collection'),
  );
  const operations = collectionOperations(listFlag(values, 'operations'));
  const evidence = evidenceFlag(values);
  const pinned = stringFlag(values, 'digest');
  if (pinned !== undefined) check.digest(pinned, '--digest');

  const built = buildSourceBundle(directory, stringFlag(values, 'feature'));
  const feature = built.bundle.feature;
  const manifest = manifestSummary(directory);
  const log = (line: string): void => {
    if (!context.json) context.stderr(line);
  };

  const pushed = await context.client.request(
    'POST',
    `/apps/${segment(app)}/features/${segment(feature)}/drafts`,
    { body: built.bytes, expect: [200, 201] },
  );
  const draft = expectDocument('draft-created', pushed.body, pushed.traceId);
  if (draft.sourceDigest !== built.sourceDigest) {
    throw new CliError(
      `the control plane recorded source digest ${draft.sourceDigest}, not the local ${built.sourceDigest}`,
      { traceId: pushed.traceId },
    );
  }
  log(`${pushed.status === 201 ? 'pushed' : 'unchanged'}: ${feature} revision ${draft.revision}`);
  const started = await context.client.request(
    'POST',
    `/apps/${segment(app)}/features/${segment(feature)}/drafts/${draft.revision}/builds`,
    { body: canonicalBytes({ environment }), expect: [200, 201] },
  );
  const created = expectDocument('build-created', started.body, started.traceId);
  log(`build ${created.buildRunId} (${started.status === 201 ? 'new' : 'existing'})`);
  const status = await waitForBuild(context, created.buildRunId, seconds(values, 900), 2000);
  if (status.state !== 'succeeded' || !status.artifactDigest) {
    if (!context.json) printBuild(context, status);
    throw new CliError(`build ${status.id} ${status.state}`, { code: 'EF0601' });
  }
  const digest = status.artifactDigest;
  if (pinned !== undefined && pinned !== digest) {
    throw new CliError(`build ${status.id} produced ${digest}, not the pinned ${pinned}`, {
      code: 'EF0602',
    });
  }
  const warnings = await unreachable(context, {
    app,
    environment,
    feature,
    digest,
    grants,
    records: { collections: unique(collections), operations },
    tenants,
  });
  const summary = [
    `${feature} ${manifest.version} for ${app}/${environment}`,
    `  build:       ${status.id}`,
    `  artifact:    ${digest}`,
    `  permissions: ${manifest.permissions.join(', ') || 'none'}`,
    `  tenants:     ${tenants.join(', ') || 'none (approve only)'}`,
    ...(grants.length > 0 ? [`  grants:      ${grants.join(', ')}`] : []),
    ...warningSummary(warnings),
  ];
  if (!context.json) for (const line of summary) context.stdout(line);
  await confirmed(
    context,
    values,
    tenants.length === 0
      ? `Approve and sign ${feature} ${manifest.version}?`
      : `Approve ${feature} ${manifest.version} and install it for ${tenants.length} tenant(s)?`,
  );
  const envelope = await approve(context, status.id, digest, evidence);
  const installed = await Promise.all(
    tenants.map(async (tenant) => {
      const response = await context.client.request(
        'PUT',
        installationPath(app, environment, tenant, feature),
        {
          body: canonicalBytes({
            artifactDigest: digest,
            grants: unique(grants),
            collections: unique(collections),
            ...(Object.keys(operations).length > 0 ? { collectionOperations: operations } : {}),
          }),
          expect: [200, 201],
        },
      );
      return expectDocument('installation-state', response.body, response.traceId);
    }),
  );
  if (context.json) {
    return emitJson(context, {
      feature,
      version: manifest.version,
      buildId: status.id,
      artifactDigest: digest,
      envelopeDigest: envelope,
      installations: installed,
      // null: this control plane cannot check (no installation-checks route).
      warnings: warnings ?? null,
    });
  }
  context.stdout(`approved ${digest} (signed envelope ${envelope})`);
  for (const state of installed) {
    context.stdout(
      `installed for ${state.tenant}: ${state.state}; the runtime picks it up on its next sync`,
    );
  }
  if (tenants.length === 0 && project !== undefined && cwd !== '') {
    context.stdout(`install it with: eachform ship ${directory} --to <tenant>`);
  }
}
