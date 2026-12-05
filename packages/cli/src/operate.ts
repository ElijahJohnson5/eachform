/**
 * Operator commands that read the environment's installations instead of asking for ids:
 * `features`, `status <feature|build-id>`, `disable <feature>` and `rollback <feature>`.
 *
 * `disable` and `rollback` look the installation up, show what changes (tenant, feature, the
 * artifact now installed and, for a rollback, the one it returns to), ask on a terminal, then send
 * the change. `--tenant` picks the tenant when the feature is installed for more than one.
 */

import { canonicalBytes } from '@eachform/protocol';

import { latestBuild } from './builds-log.ts';
import type { Invocation } from './cli-io.ts';
import {
  check,
  emitJson,
  expectDocument,
  fetchBuild,
  fetchInstallations,
  inSync,
  installationPath,
  printBuild,
  printInstallation,
  waitForBuild,
} from './commands.ts';
import { confirmed } from './confirm.ts';
import { CliError, UsageError } from './errors.ts';
import { requiredFlag, seconds, stringFlag } from './flags.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

function target(invocation: Invocation): { app: string; environment: string } {
  return {
    app: check.app(requiredFlag(invocation.values, 'app')),
    environment: check.environment(requiredFlag(invocation.values, 'env')),
  };
}

/** `eachform features`: what is installed in the environment, by feature. */
export async function featuresCommand(invocation: Invocation): Promise<void> {
  const { context } = invocation;
  const { app, environment } = target(invocation);
  const states = await fetchInstallations(context, app, environment);
  if (context.json) return emitJson(context, { app, environment, installations: states });
  if (states.length === 0) {
    context.stdout(
      `nothing is installed in ${app}/${environment}; install a feature with: eachform ship <dir> --to <tenant>`,
    );
    return;
  }
  const byFeature = Map.groupBy(states, (state) => state.feature);
  context.stdout(`${app}/${environment}`);
  for (const [feature, installed] of [...byFeature].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    const versions = [...new Set(installed.map((state) => state.version))].join(', ');
    const behind = installed.filter((state) => !inSync(state)).length;
    context.stdout(
      `  ${feature}  ${versions}  ${installed.length} tenant(s)${behind > 0 ? `, ${behind} not in sync yet` : ''}`,
    );
    for (const state of installed) {
      context.stdout(
        `    ${state.tenant}  ${state.state}  ${state.version}  ${inSync(state) ? 'in sync' : 'syncing'}`,
      );
    }
  }
}

/** `eachform status <feature|build-id> [--wait]`. */
export async function statusCommand(invocation: Invocation): Promise<void> {
  const { context, values, positionals, project } = invocation;
  const subject = positionals[0] ?? '';
  if (UUID.test(subject)) {
    const waiting = values['wait'] === true;
    const status = waiting
      ? await waitForBuild(context, subject, seconds(values, 900), 2000)
      : await fetchBuild(context, subject);
    if (context.json) return emitJson(context, status);
    printBuild(context, status);
    if (waiting && status.state !== 'succeeded') {
      throw new CliError(`build ${status.id} ${status.state}`, { code: 'EF0601' });
    }
    return;
  }
  const feature = check.feature(subject);
  const { app, environment } = target(invocation);
  const states = (await fetchInstallations(context, app, environment)).filter(
    (state) => state.feature === feature,
  );
  const logged =
    project === undefined ? undefined : latestBuild(project.root, app, environment, feature);
  if (context.json)
    return emitJson(context, { feature, installations: states, latestBuild: logged ?? null });
  context.stdout(`${feature} in ${app}/${environment}`);
  if (logged !== undefined) {
    context.stdout(
      `  last shipped from here: build ${logged.buildId}, ${logged.version ?? ''} ${logged.artifactDigest}`,
    );
  }
  if (states.length === 0) context.stdout('  not installed for any tenant');
  for (const state of states) printInstallation(context, state);
}

async function reasonFor(invocation: Invocation, action: string): Promise<string> {
  const given = stringFlag(invocation.values, 'reason');
  const reason = (
    given ??
    (invocation.io.prompt === undefined
      ? undefined
      : await invocation.io.prompt(`Why ${action}? (recorded in the audit log) `))
  )?.trim();
  if (reason === undefined) throw new UsageError('--reason is required');
  if (reason.length === 0 || reason.length > 1000) {
    throw new UsageError('--reason must be 1 to 1000 characters');
  }
  return reason;
}

/** `eachform disable|rollback <feature> [--tenant <t>] [--reason <r>] [--yes]`. */
export async function changeCommand(invocation: Invocation): Promise<void> {
  const { context, values, positionals } = invocation;
  const action = invocation.name === 'rollback' ? 'rollback' : 'disable';
  const feature = check.feature(positionals[0] ?? '');
  const { app, environment } = target(invocation);
  const tenantFlag = stringFlag(values, 'tenant');
  const installed = (await fetchInstallations(context, app, environment)).filter(
    (state) =>
      state.feature === feature && (tenantFlag === undefined || state.tenant === tenantFlag),
  );
  if (installed.length === 0) {
    throw new CliError(
      `${feature} is not installed${tenantFlag === undefined ? '' : ` for ${tenantFlag}`} in ${app}/${environment}`,
      { code: 'EF0604' },
    );
  }
  const [state] = installed;
  if (state === undefined || installed.length > 1) {
    throw new UsageError(
      `${feature} is installed for ${installed.length} tenants (${installed.map((item) => item.tenant).join(', ')}): pass --tenant`,
    );
  }
  if (action === 'rollback' && state.previousArtifact === null) {
    throw new CliError(`${feature} for ${state.tenant} has no earlier artifact to return to`, {
      code: 'EF0603',
    });
  }
  const summary =
    action === 'rollback'
      ? `Roll back ${feature} for ${state.tenant} in ${app}/${environment}: from ${state.version} (${state.artifact}) to ${state.previousArtifact ?? ''}`
      : `Disable ${feature} ${state.version} (${state.artifact}) for ${state.tenant} in ${app}/${environment}`;
  if (!context.json) context.stdout(summary);
  const reason = await reasonFor(invocation, action === 'rollback' ? 'roll back' : 'disable');
  await confirmed(context, values, `${action === 'rollback' ? 'Roll back' : 'Disable'} now?`);
  const response = await context.client.request(
    'POST',
    `${installationPath(app, environment, state.tenant, feature)}/${action}`,
    { body: canonicalBytes({ reason }), expect: [200] },
  );
  const changed = expectDocument('installation-state', response.body, response.traceId);
  if (context.json) return emitJson(context, changed);
  printInstallation(context, changed);
}
