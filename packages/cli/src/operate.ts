/**
 * Operator commands that read the environment's installations instead of asking for ids:
 * `features`, `status <feature|build-id>`, `disable <feature>`, `enable <feature>` and
 * `rollback <feature>`.
 *
 * `disable`, `enable` and `rollback` look the installation up, show what changes (tenant, feature,
 * the artifact now installed and, for a rollback, the one it returns to), ask on a terminal, then send
 * the change bound to the artifact it showed (`If-Match`): when the installation moved in between,
 * the control plane refuses and nothing changes (EF0606). `--tenant` picks the tenant when the
 * feature is installed for more than one. `status <feature>` shows the feature's latest build in
 * the environment from the control plane's build list.
 */

import { canonicalBytes } from '@eachform/protocol';
import type { InstallationState } from '@eachform/protocol';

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
import { latestBuild } from './control-plane.ts';
import { ApiError, CliError, UsageError } from './errors.ts';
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
  const { context, values, positionals } = invocation;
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
  const latest = await latestBuild(context.client, app, environment, feature);
  if (context.json)
    return emitJson(context, { feature, installations: states, latestBuild: latest ?? null });
  context.stdout(`${feature} in ${app}/${environment}`);
  context.stdout(
    latest === undefined
      ? '  no build in this environment yet'
      : `  latest build: ${latest.id} ${latest.state}${latest.version === undefined ? '' : ` ${latest.version}`}${latest.artifactDigest === undefined ? '' : ` ${latest.artifactDigest}`}`,
  );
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

type Change = 'disable' | 'enable' | 'rollback';

/** How each change reads: the summary's verb, the question and the reason prompt. */
const WORDS: Readonly<Record<Change, { readonly ask: string; readonly why: string }>> = {
  disable: { ask: 'Disable now?', why: 'disable' },
  enable: { ask: 'Turn on now?', why: 'turn it on' },
  rollback: { ask: 'Roll back now?', why: 'roll back' },
};

function changeOf(name: string): Change {
  return name === 'rollback' || name === 'enable' ? name : 'disable';
}

/**
 * What a change does, in one line. A tenant's own turn-off (ADR-0042) is theirs to undo:
 * disabling keeps it off for the provider, and enabling is refused by the control plane.
 */
function changeSummary(change: Change, state: InstallationState, where: string): string {
  const { feature, tenant, version, artifact } = state;
  const byTenant = state.turnedOffBy === 'tenant';
  switch (change) {
    case 'rollback':
      return `Roll back ${feature} for ${tenant} in ${where}: from ${version} (${artifact}) to ${state.previousArtifact ?? ''}`;
    case 'enable':
      return byTenant
        ? `${tenant} turned ${feature} off in Studio; they turn it on again there (asking anyway: the control plane decides)`
        : `Turn ${feature} ${version} (${artifact}) on again for ${tenant} in ${where}`;
    default:
      return byTenant
        ? `Keep ${feature} ${version} (${artifact}) off for ${tenant} in ${where}: they turned it off in Studio; after this only you can turn it on`
        : `Disable ${feature} ${version} (${artifact}) for ${tenant} in ${where}`;
  }
}

/** `eachform disable|enable|rollback <feature> [--tenant <t>] [--reason <r>] [--yes]`. */
export async function changeCommand(invocation: Invocation): Promise<void> {
  const { context, values, positionals } = invocation;
  const action = changeOf(invocation.name);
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
  if (!context.json) context.stdout(changeSummary(action, state, `${app}/${environment}`));
  const reason = await reasonFor(invocation, WORDS[action].why);
  await confirmed(context, values, WORDS[action].ask);
  const response = await context.client
    .request('POST', `${installationPath(app, environment, state.tenant, feature)}/${action}`, {
      body: canonicalBytes({ reason }),
      headers: { 'if-match': `"${state.artifact}"` },
      expect: [200],
    })
    .catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 412) {
        throw new CliError(
          `${feature} for ${state.tenant} changed after it was shown (${error.serverMessage ?? 'another artifact is installed now'})`,
          { code: 'EF0606', traceId: error.traceId },
        );
      }
      throw error;
    });
  const changed = expectDocument('installation-state', response.body, response.traceId);
  if (context.json) return emitJson(context, changed);
  printInstallation(context, changed);
}
