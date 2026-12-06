// M5′ freeze (adaptive experience plan §14; self-service plan §8): what "frozen" means for the
// breadth run, measured from the working tree, so a hidden host, policy, engine or prompt change
// between features shows up as a different digest. A part's digest covers every tracked or
// untracked (not ignored) file under it, by content, so committing a file changes nothing.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { capture, REPO } from '../managed/service.ts';

/** The parts of the system the run must not change, by repo path. */
export const FROZEN_PARTS = {
  /** The host: app code, its contract and catalog source, plans, previews and scripts. */
  host: ['apps/reference-field-service'],
  /** The authoring engine: prompts, tools, adapters, checker and lowering (model-facing). */
  engine: ['packages/authoring'],
  /** What renders and relays Studio and features in the host. */
  sdks: ['packages/studio', 'packages/server-sdk', 'packages/react-sdk', 'packages/protocol'],
  /** Wire schemas, the policy presets and evaluator, and the control plane. */
  platform: ['protocol', 'crates', 'apps/management'],
} as const;

export type FrozenPart = keyof typeof FROZEN_PARTS;
export type PartDigests = Readonly<Record<FrozenPart, string>>;

function sha256(data: string | Buffer): string {
  return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

async function git(args: readonly string[]): Promise<string> {
  const result = await capture('git', args, { PATH: process.env['PATH'] ?? '' }, REPO);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

/**
 * The digest of one repo path: every tracked or untracked (not ignored) file under it, by content.
 * Committing changes nothing; editing, adding or deleting a file does.
 */
async function pathDigest(path: string): Promise<string> {
  const listed = await git([
    'ls-files',
    '-z',
    '--cached',
    '--others',
    '--exclude-standard',
    '--',
    path,
  ]);
  const files = [...new Set(listed.split('\0').filter((file) => file !== ''))].toSorted();
  const hash = createHash('sha256').update(`${path}\n`);
  for (const file of files) {
    const absolute = `${REPO}${file}`;
    // A tracked file deleted from the working tree is gone from the part.
    if (existsSync(absolute)) hash.update(`${file}\n${sha256(readFileSync(absolute))}\n`);
  }
  return `sha256:${hash.digest('hex')}`;
}

/** The digest of every frozen part now. */
export async function partDigests(): Promise<PartDigests> {
  const entries = await Promise.all(
    Object.entries(FROZEN_PARTS).map(async ([part, paths]) => {
      const digests = await Promise.all(paths.map(pathDigest));
      return [part, sha256(digests.join('\n'))] as const;
    }),
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every FrozenPart key is mapped above
  return Object.fromEntries(entries) as unknown as PartDigests;
}

/** The parts whose digest differs between two measurements. */
export function changedParts(before: PartDigests, after: PartDigests): FrozenPart[] {
  const parts: readonly FrozenPart[] = ['host', 'engine', 'sdks', 'platform'];
  return parts.filter((part) => before[part] !== after[part]);
}

/** The commit and whether frozen paths have uncommitted changes. */
export async function commitInfo(): Promise<{ commit: string; branch: string; dirty: string[] }> {
  const commit = (await git(['rev-parse', 'HEAD'])).trim();
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  const paths = Object.values(FROZEN_PARTS).flat();
  const status = await git(['status', '--porcelain=v1', '--untracked-files=all', '--', ...paths]);
  return { commit, branch, dirty: status.split('\n').filter((line) => line.trim() !== '') };
}

/** sha256 of a file, or `missing`. */
export function fileDigest(path: string): string {
  return existsSync(path) ? sha256(readFileSync(path)) : 'missing';
}

/** sha256 of the given repo files' contents together (model-facing prompts and tools). */
export function filesDigest(paths: readonly string[]): string {
  return sha256(paths.map((path) => `${path}\n${fileDigest(`${REPO}${path}`)}`).join('\n'));
}

/** The files that make up what the model is told (prompts, tool definitions, the brief). */
export const MODEL_FACING = [
  'packages/authoring/src/prompt.ts',
  'packages/authoring/src/tool-prompt.ts',
  'packages/authoring/src/tool-defs.ts',
  'packages/authoring/src/brief.ts',
  'packages/authoring/src/schema-bundle.ts',
  'apps/reference-field-service/src/server/studio-authoring.ts',
] as const;

/** The built artifacts the stack runs (a rebuild between features shows up here). */
export function builtDigests(): Record<string, string> {
  const nextBuild = `${REPO}apps/reference-field-service/.next/BUILD_ID`;
  return {
    'reference app build (next BUILD_ID)': existsSync(nextBuild)
      ? readFileSync(nextBuild, 'utf8').trim()
      : 'missing',
    'management binary': fileDigest(`${REPO}target/debug/management`),
    'runtime binary': fileDigest(`${REPO}target/debug/eachform-runtime`),
    'build-worker binary': fileDigest(`${REPO}target/debug/eachform-build-worker`),
  };
}
