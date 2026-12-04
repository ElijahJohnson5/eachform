/**
 * `eachform plan check` and `eachform plan build` (ADR-0015): the FeaturePlanV1 checker and
 * lowering on files. Local only: no API call, no network.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { ProtocolError, parseJson, validateValue } from '@eachform/protocol';

import type { CommandIo } from '../commands.ts';
import { CliError, printable } from '../errors.ts';
import { checkPlan } from './check.ts';
import type { PlanCheck, PlanDiagnostic } from './check.ts';
import { lowerPlan } from './lower.ts';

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

/** `eachform plan build`: check, then write the lowered bundle into `out`. */
export async function planBuild(
  io: CommandIo,
  files: PlanFiles & { readonly out: string },
): Promise<void> {
  const { result, catalog } = await check(files);
  print(io, files, result);
  if (!result.ok || !result.plan)
    throw new CliError('the plan has errors (see above); nothing written');
  validateValue('capability-catalog', catalog); // already checked by checkPlan
  const bundle = lowerPlan(result.plan, catalog);
  for (const file of bundle.files) {
    const path = join(files.out, file.path);
    // oxlint-disable-next-line no-await-in-loop -- a few small files, in a stable order
    await mkdir(dirname(path), { recursive: true });
    // oxlint-disable-next-line no-await-in-loop -- see above
    await writeFile(path, file.text, 'utf8');
  }
  if (!files.json) {
    io.stdout(`wrote ${bundle.files.length} files to ${files.out}`);
    io.stdout(`manifest ${bundle.manifestDigest}`);
  }
}
