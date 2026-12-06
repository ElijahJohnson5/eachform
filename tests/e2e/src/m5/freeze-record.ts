// Records an M5′ freeze manifest for a running stack after the provider's setup, and the
// frozen-host checks the run keeps writing (one JSON line per check) so the report can say
// whether anything changed between features.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { capture, REPO } from '../managed/service.ts';
import { writeDoc } from './doc-file.ts';
import type { FrozenPart, PartDigests } from './freeze.ts';
import {
  builtDigests,
  changedParts,
  commitInfo,
  filesDigest,
  MODEL_FACING,
  partDigests,
} from './freeze.ts';
import type { FreezeManifest } from './manifest.ts';
import { renderFreeze } from './manifest.ts';
import type { ModelChoice } from './model.ts';
import type { ProviderSetup } from './setup.ts';
import { RESHAPE_FEATURE } from './setup.ts';
import type { StackFile } from './stack.ts';
import { TENANTS } from './stack.ts';

async function version(command: string, args: readonly string[]): Promise<string> {
  const result = await capture(command, args, { PATH: process.env['PATH'] ?? '' }, REPO).catch(
    () => ({ code: 1, stdout: '', stderr: '' }),
  );
  return result.code === 0 ? (result.stdout.trim().split('\n')[0] ?? '') : 'unavailable';
}

function packageVersion(path: string): string {
  const parsed: unknown = JSON.parse(readFileSync(`${REPO}${path}/package.json`, 'utf8'));
  return typeof parsed === 'object' && parsed !== null
    ? String(Reflect.get(parsed, 'version'))
    : '?';
}

export interface FreezeInput {
  readonly purpose: FreezeManifest['purpose'];
  readonly stack: StackFile;
  readonly setup: ProviderSetup;
  readonly model: ModelChoice;
  readonly out: string;
}

/** Measures everything and writes the manifest; returns it. */
export async function recordFreeze(input: FreezeInput): Promise<FreezeManifest> {
  const [git, parts, rustc, buildWorkerImage] = await Promise.all([
    commitInfo(),
    partDigests(),
    version('rustc', ['--version']),
    version('docker', ['images', '--no-trunc', '--quiet', 'eachform-build-worker:dev']),
  ]);
  const manifest: FreezeManifest = {
    freeze: 1,
    recordedAt: new Date().toISOString(),
    purpose: input.purpose,
    git,
    parts,
    modelFacing: filesDigest(MODEL_FACING),
    built: { ...builtDigests(), 'build-worker image': buildWorkerImage },
    versions: {
      node: process.version,
      rustc,
      '@eachform/server': packageVersion('packages/server-sdk'),
      '@eachform/react': packageVersion('packages/react-sdk'),
      '@eachform/studio': packageVersion('packages/studio'),
      '@eachform/authoring': packageVersion('packages/authoring'),
    },
    contract: { digest: input.setup.contract, catalog: input.setup.catalog },
    policy: input.setup.policy,
    model: {
      kind: input.model.kind,
      id: input.model.kind === 'none' ? 'none' : input.model.model,
    },
    stack: {
      app: input.stack.appUrl,
      management: input.stack.managementUrl,
      runtime: input.stack.runtimeUrl,
      controlDatabase: input.stack.controlDatabase,
      appDatabase: input.stack.appDatabase,
      environmentId: input.stack.environmentId,
    },
    tenants: TENANTS.map((id) => ({
      id,
      name: id === 'tenant-a' ? 'Acme Solar Installations' : 'Birch Mechanical Services',
      studio: true,
    })),
    reshape: { feature: RESHAPE_FEATURE, artifact: input.setup.reshape.artifact, installed: false },
  };
  mkdirSync(dirname(input.out), { recursive: true });
  writeDoc(input.out, renderFreeze(manifest));
  return manifest;
}

/** One frozen-host check: the parts that differ from the freeze now. */
export interface CheckLine {
  readonly at: string;
  readonly changed: readonly FrozenPart[];
}

export async function appendCheck(file: string, frozen: PartDigests): Promise<CheckLine> {
  const line: CheckLine = {
    at: new Date().toISOString(),
    changed: changedParts(frozen, await partDigests()),
  };
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${JSON.stringify(line)}\n`);
  return line;
}

export function readChecks(file: string): { at: Date; changed: FrozenPart[] }[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by appendCheck
      const parsed = JSON.parse(line) as CheckLine;
      return { at: new Date(parsed.at), changed: [...parsed.changed] };
    });
}
