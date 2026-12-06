/**
 * `eachform check [--candidate]` (CI) and `eachform contracts sync`.
 *
 * `check` probes the server (its module, or `server.command` for a host in any language),
 * exports the contract and catalog, and compares them with the committed exports: exit 0 in sync,
 * 1 drifted (EF0501). `--write` updates the committed files instead (no control plane needed).
 * With `--candidate` it also classifies the change against the committed contract (`compat.ts`)
 * instead of failing on it: exit 0 compatible, 1 incompatible (EF0502), 2 needs review (EF0503).
 *
 * `contracts sync` exports from the server, writes the committed exports (for the linked
 * environment), registers contract and catalog in the target environment and activates the
 * contract: it asks first outside development environments.
 */

import { relative } from 'node:path';

import { canonicalBytes } from '@eachform/protocol';

import type { Invocation } from './cli-io.ts';
import { check, registerContract, segment } from './commands.ts';
import { compareContracts } from './compat.ts';
import type { CompatReport } from './compat.ts';
import { confirmed } from './confirm.ts';
import { CliError } from './errors.ts';
import { compareExport, readExport, writeExport } from './exports.ts';
import type { ExportState } from './exports.ts';
import { requiredFlag } from './flags.ts';
import { exportFromServer, serverLabel } from './probe-project.ts';
import type { ProbeResult } from './probe.ts';
import { projectPaths, requireProject } from './project.ts';
import type { Project } from './project.ts';

type Exported = Extract<ProbeResult, { ok: true }>;

const LABEL: Readonly<Record<ExportState, string>> = {
  same: 'ok   ',
  differs: 'DRIFT',
  missing: 'MISSING',
  invalid: 'INVALID',
};

/** Development environments: `contracts sync` activates there without asking. */
export function isDevEnvironment(name: string): boolean {
  return /^(dev|development|local|sandbox)(-|$)/u.test(name);
}

/** `eachform check [--candidate]`. */
export async function checkCommand(invocation: Invocation): Promise<void> {
  const { context, values, cwd } = invocation;
  const project = invocation.project ?? requireProject(cwd);
  const paths = projectPaths(project);
  const exported = await exportFromServer(invocation, project);
  const written: string[] = [];
  if (values['write'] === true) {
    for (const [path, value] of [
      [paths.contract, exported.contract],
      [paths.catalog, exported.catalog],
    ] as const) {
      if (value !== undefined && writeExport(path, value))
        written.push(relative(project.root, path));
    }
  }
  const contract = compareExport(
    paths.contract,
    exported.contract ?? { digest: '', document: null },
  );
  const catalog = compareExport(paths.catalog, exported.catalog ?? { digest: '', document: null });
  let compatibility: CompatReport | undefined;
  if (values['candidate'] === true) {
    const baseline = readExport(paths.contract);
    compatibility =
      typeof baseline === 'string'
        ? { verdict: 'compatible', issues: [], added: ['(no committed contract to compare with)'] }
        : compareContracts(baseline.value, exported.contract?.document);
  }
  const rel = (path: string): string => relative(project.root, path) || path;
  if (context.json) {
    context.stdout(
      JSON.stringify(
        {
          server: serverLabel(project),
          contract: {
            path: rel(paths.contract),
            state: contract,
            digest: exported.contract?.digest,
          },
          catalog: { path: rel(paths.catalog), state: catalog, digest: exported.catalog?.digest },
          ...(compatibility === undefined ? {} : { compatibility }),
          written,
        },
        null,
        2,
      ),
    );
  } else {
    for (const path of written) context.stdout(`wrote ${path}`);
    context.stdout(`eachform check: ${serverLabel(project)} against the committed exports`);
    context.stdout(
      `  ${LABEL[contract]}  contract  ${rel(paths.contract)}  ${exported.contract?.digest ?? ''}`,
    );
    context.stdout(
      `  ${LABEL[catalog]}  catalog   ${rel(paths.catalog)}  ${exported.catalog?.digest ?? ''}`,
    );
    if (compatibility !== undefined) {
      context.stdout(`  compatibility with the committed contract: ${compatibility.verdict}`);
      for (const issue of compatibility.issues) {
        context.stdout(`    ${issue.verdict}  ${issue.section} ${issue.name}: ${issue.detail}`);
      }
      for (const added of compatibility.added) context.stdout(`    added  ${added}`);
    }
  }
  if (compatibility?.verdict === 'incompatible') {
    throw new CliError('the contract change is incompatible', { code: 'EF0502' });
  }
  // With --candidate a change is expected: the verdict alone decides.
  if (compatibility === undefined && (contract !== 'same' || catalog !== 'same')) {
    throw new CliError('the committed exports do not match the server module', { code: 'EF0501' });
  }
  if (compatibility?.verdict === 'unknown') {
    throw new CliError('the contract change needs review', { code: 'EF0503', exitCode: 2 });
  }
}

/** What {@link syncContract} did. */
export interface SyncResult {
  readonly contract: string;
  readonly catalog: string | undefined;
  readonly created: boolean;
  readonly written: readonly string[];
}

/**
 * Exports from the server module for `app`/`environment`, writes the committed exports when that
 * is the project's linked environment, registers contract and catalog and activates the contract
 * (after `confirm` resolves).
 */
export async function syncContract(
  invocation: Invocation,
  project: Project,
  target: { readonly app: string; readonly environment: string },
  confirm: (summary: string) => Promise<void>,
): Promise<SyncResult> {
  const exported: Exported = await exportFromServer(invocation, project, target);
  const paths = projectPaths(project);
  const written: string[] = [];
  const linked = project.file.app === target.app && project.file.environment === target.environment;
  if (linked && exported.contract !== undefined && exported.catalog !== undefined) {
    if (writeExport(paths.contract, exported.contract))
      written.push(relative(project.root, paths.contract));
    if (writeExport(paths.catalog, exported.catalog))
      written.push(relative(project.root, paths.catalog));
  }
  const registered = await registerContract(
    invocation.context,
    canonicalBytes(exported.contract?.document),
    target.app,
    target.environment,
    exported.catalog === undefined ? undefined : canonicalBytes(exported.catalog.document),
    'the exported contract',
  );
  await confirm(
    `Activate contract ${registered.digest} in ${target.app}/${target.environment}? New builds and Studio drafts use it.`,
  );
  await invocation.context.client.request(
    'POST',
    `/apps/${segment(target.app)}/environments/${segment(target.environment)}/contracts/${registered.digest}/activate`,
    { expect: [204] },
  );
  return {
    contract: registered.digest,
    catalog: registered.catalog?.digest,
    created: registered.created,
    written,
  };
}

/** `eachform contracts sync [--yes]`. */
export async function contractsSync(invocation: Invocation): Promise<void> {
  const { context, values, cwd } = invocation;
  const project = invocation.project ?? requireProject(cwd);
  const target = {
    app: check.app(requiredFlag(values, 'app')),
    environment: check.environment(requiredFlag(values, 'env')),
  };
  const result = await syncContract(invocation, project, target, async (question) => {
    if (isDevEnvironment(target.environment)) return;
    await confirmed(context, values, question);
  });
  if (context.json) {
    context.stdout(JSON.stringify({ ...target, ...result, activated: true }, null, 2));
    return;
  }
  for (const path of result.written) context.stdout(`wrote ${path}`);
  context.stdout(
    `${result.created ? 'registered' : 'already registered'} contract ${result.contract}${result.catalog === undefined ? '' : ` and catalog ${result.catalog}`}`,
  );
  context.stdout(`activated it in ${target.app}/${target.environment}`);
}
