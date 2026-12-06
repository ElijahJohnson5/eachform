/**
 * `eachform plan check` and `eachform plan build` (ADR-0015): the FeaturePlanV1 checker and
 * lowering on files. Local only: no API call, no network. A plan with pages lowers into a
 * declarative bundle (`lower.ts`, ADR-0017); a plan with guards into a source bundle that the
 * build worker compiles (`guard-lower.ts`, ADR-0022), optionally with the author's acceptance
 * cases (`--acceptance`: drafting help, never release evidence, ADR-0026). A plan with pages and
 * guards gets one source bundle holding both: the declared pages pass through the build, the
 * guards are compiled, and one manifest pins them (ADR-0026).
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { checkPlan, lowerGuards, lowerPlan } from '@eachform/authoring/plan';
import type { LoweredFile, PlanCheck, PlanDiagnostic } from '@eachform/authoring/plan';
import { ProtocolError, parseJson, validateValue } from '@eachform/protocol';

import type { CommandIo } from '../commands.ts';
import { CliError, printable } from '../errors.ts';
import { requiredFlag, stringFlag } from '../flags.ts';
import type { Values } from '../flags.ts';

/** Files a plan command reads. */
export interface PlanFiles {
  readonly catalog: string;
  readonly contract: string;
  readonly plan: string;
  /** Print diagnostics as JSON. */
  readonly json?: boolean;
}

async function readJson(what: string, file: string): Promise<unknown> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(file);
  } catch {
    throw new CliError(`cannot read the ${what} ${printable(file, 200)}`);
  }
  try {
    return parseJson(bytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'invalid JSON';
    throw new CliError(
      `the ${what} ${printable(file, 200)} is not JSON: ${printable(detail, 200)}`,
    );
  }
}

/** Human-readable lines for diagnostics: severity, code, pointer, message and the alternative. */
export function diagnosticLines(diagnostics: readonly PlanDiagnostic[]): string[] {
  return diagnostics.flatMap((d) => [
    `${d.severity} ${d.code} at ${d.pointer || '/'}: ${d.message}`,
    `  instead: ${d.alternative}`,
  ]);
}

async function check(files: PlanFiles): Promise<{ result: PlanCheck; catalog: unknown }> {
  const [catalog, contract, plan] = await Promise.all([
    readJson('catalog', files.catalog),
    readJson('contract', files.contract),
    readJson('plan', files.plan),
  ]);
  try {
    return { result: checkPlan({ plan, catalog, contract }), catalog };
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    throw new CliError(
      `the catalog or contract is not a valid protocol document: ${printable(error.message, 300)}`,
    );
  }
}

function print(io: CommandIo, files: PlanFiles, result: PlanCheck): void {
  if (files.json) {
    io.stdout(JSON.stringify({ ok: result.ok, diagnostics: result.diagnostics }, null, 2));
    return;
  }
  for (const line of diagnosticLines(result.diagnostics)) io.stdout(line);
}

/** `eachform plan check`: exit 1 with diagnostics when the plan has errors. */
export async function planCheck(io: CommandIo, files: PlanFiles): Promise<void> {
  const { result } = await check(files);
  print(io, files, result);
  if (!result.ok) throw new CliError('the plan has errors (see above)');
  if (!files.json) io.stdout(`plan ok (catalog ${result.catalogDigest})`);
}

/** What `eachform plan build` writes and prints. */
interface Built {
  readonly files: readonly LoweredFile[];
  readonly lines: readonly string[];
}

/** `eachform plan build`: check, then write the lowered bundle into `out`. */
export async function planBuild(
  io: CommandIo,
  files: PlanFiles & { readonly out: string; readonly acceptance?: string | undefined },
): Promise<void> {
  const { result, catalog } = await check(files);
  print(io, files, result);
  if (!result.ok || !result.plan)
    throw new CliError('the plan has errors (see above); nothing written');
  validateValue('capability-catalog', catalog); // already checked by checkPlan
  let built: Built;
  if (result.plan.guards === undefined) {
    if (files.acceptance !== undefined) {
      throw new CliError(
        '--acceptance is for plans with guards (a page plan has no guard to test)',
      );
    }
    const bundle = lowerPlan(result.plan, catalog);
    built = { files: bundle.files, lines: [`manifest ${bundle.manifestDigest}`] };
  } else {
    const acceptance =
      files.acceptance === undefined
        ? undefined
        : await readJson('acceptance cases', files.acceptance);
    const bundle = lowerGuards(result.plan, catalog, acceptance);
    const pages = Object.entries(bundle.pages?.manifest.pages ?? {}).map(
      ([id, page]) => `page ${id} ${page?.ui.digest ?? ''}`,
    );
    // Panels and region layouts (ADR-0031), each as the build will pin it.
    const trees = Object.entries(bundle.pages?.manifest.ui ?? {}).map(
      ([slot, file]) => `ui ${slot} ${file?.digest ?? ''}`,
    );
    const storage = bundle.pages?.manifest.storage;
    built = {
      files: bundle.files,
      lines: [
        `plan ${bundle.planDigest}`,
        ...Object.entries(bundle.rules).map(([hook, digest]) => `rules ${hook} ${digest}`),
        ...pages,
        ...trees,
        ...(storage === undefined ? [] : [`storage ${storage.digest}`]),
        `source ${bundle.sourceDigest} (eachform feature push ${files.out}, then build)`,
      ],
    };
  }
  for (const file of built.files) {
    const path = join(files.out, file.path);
    // oxlint-disable-next-line no-await-in-loop -- a few small files, in a stable order
    await mkdir(dirname(path), { recursive: true });
    // oxlint-disable-next-line no-await-in-loop -- see above
    await writeFile(path, file.text, 'utf8');
  }
  if (!files.json) {
    io.stdout(`wrote ${built.files.length} files to ${files.out}`);
    for (const line of built.lines) io.stdout(line);
  }
}

/** Runs `plan check` or `plan build` with the CLI's parsed flags. */
export function planCommand(
  io: CommandIo,
  name: 'plan check' | 'plan build',
  positionals: readonly string[],
  values: Values,
): Promise<void> {
  const files = {
    plan: positionals[0] ?? '',
    catalog: requiredFlag(values, 'catalog'),
    contract: requiredFlag(values, 'contract'),
    json: values['json'] === true,
  };
  if (name === 'plan check') return planCheck(io, files);
  const out = requiredFlag(values, 'out');
  return planBuild(io, { ...files, out, acceptance: stringFlag(values, 'acceptance') });
}
