// The M5′ freeze manifest (docs/m5/freeze.md): written once when the run's stack is up and the
// provider setup is done, before the owner's first prompt. Human-readable tables plus one JSON
// block the report reads back (and re-measures against).
import { readFileSync } from 'node:fs';

import type { PartDigests } from './freeze.ts';
import { FROZEN_PARTS, MODEL_FACING } from './freeze.ts';

export interface FreezeManifest {
  readonly freeze: 1;
  readonly recordedAt: string;
  readonly purpose: 'owner-run' | 'rehearsal' | 'dry-run';
  readonly git: {
    readonly commit: string;
    readonly branch: string;
    readonly dirty: readonly string[];
  };
  readonly parts: PartDigests;
  readonly modelFacing: string;
  readonly built: Readonly<Record<string, string>>;
  readonly versions: Readonly<Record<string, string>>;
  readonly contract: { readonly digest: string; readonly catalog: string };
  readonly policy: {
    readonly preset: string;
    readonly revision: number;
    readonly digest: string;
    readonly noReviewActions: readonly string[];
  };
  readonly model: { readonly kind: string; readonly id: string };
  readonly stack: {
    readonly app: string;
    readonly management: string;
    readonly runtime: string;
    readonly controlDatabase: string;
    readonly appDatabase: string;
    readonly environmentId: string;
  };
  readonly tenants: readonly {
    readonly id: string;
    readonly name: string;
    readonly studio: boolean;
  }[];
  readonly reshape: {
    readonly feature: string;
    readonly artifact: string;
    readonly installed: boolean;
  };
}

const BLOCK = /```json freeze\n([\s\S]*?)\n```/;

const row = (name: string, value: string) => `| ${name} | \`${value}\` |`;

export function renderFreeze(manifest: FreezeManifest): string {
  return `${[
    `# M5′ freeze manifest (${manifest.purpose})`,
    '',
    `Recorded ${manifest.recordedAt} by ${manifest.purpose === 'rehearsal' ? 'the M5′ rehearsal (`tests/e2e/src/m5-rehearsal.e2e.ts`)' : '`scripts/m5.sh up`'}, before the first prompt. Nothing below may change during the run (adaptive experience plan §14; self-service plan §8). \`scripts/m5.sh report\` re-measures it and flags any difference.`,
    '',
    '## Source',
    '',
    '| What | Value |',
    '| --- | --- |',
    row('commit', manifest.git.commit),
    row('branch', manifest.git.branch),
    `| uncommitted changes in frozen paths | ${manifest.git.dirty.length === 0 ? 'none' : manifest.git.dirty.map((line) => `\`${line.trim()}\``).join(', ')} |`,
    ...Object.entries(FROZEN_PARTS).map(([part, paths]) =>
      row(`${part} (${paths.join(', ')})`, String(Reflect.get(manifest.parts, part))),
    ),
    row(`model-facing prompts and tools (${MODEL_FACING.length} files)`, manifest.modelFacing),
    ...Object.entries(manifest.built).map(([name, value]) => row(name, value)),
    ...Object.entries(manifest.versions).map(([name, value]) => row(name, value)),
    '',
    '## Integration',
    '',
    '| What | Value |',
    '| --- | --- |',
    row('contract', manifest.contract.digest),
    row('capability catalog', manifest.contract.catalog),
    row('publish policy preset', manifest.policy.preset),
    row('publish policy revision', String(manifest.policy.revision)),
    row('publish policy digest', manifest.policy.digest),
    `| actions tenants may use without review | ${manifest.policy.noReviewActions.map((a) => `\`${a}\``).join(', ') || 'none'} |`,
    row('model', `${manifest.model.kind}: ${manifest.model.id}`),
    row(
      'reshape fixture',
      `${manifest.reshape.feature} ${manifest.reshape.artifact} (installed: ${manifest.reshape.installed})`,
    ),
    '',
    '## Stack',
    '',
    '| What | Value |',
    '| --- | --- |',
    row('reference app', manifest.stack.app),
    row('Console (management)', manifest.stack.management),
    row('runtime', manifest.stack.runtime),
    row('control database', manifest.stack.controlDatabase),
    row('app database', manifest.stack.appDatabase),
    row('environment id', manifest.stack.environmentId),
    `| tenants | ${manifest.tenants.map((t) => `${t.name} (\`${t.id}\`, Studio ${t.studio ? 'on' : 'off'})`).join(', ')} |`,
    '',
    '## Machine-readable',
    '',
    '```json freeze',
    JSON.stringify(manifest, null, 2),
    '```',
  ].join('\n')}\n`;
}

export function parseFreeze(markdown: string): FreezeManifest {
  const match = BLOCK.exec(markdown);
  if (match?.[1] === undefined) throw new Error('no ```json freeze block in the freeze manifest');
  const value: unknown = JSON.parse(match[1]);
  if (typeof value !== 'object' || value === null || Reflect.get(value, 'freeze') !== 1) {
    throw new Error('the freeze manifest block is not a freeze manifest');
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by renderFreeze
  return value as FreezeManifest;
}

export function readFreeze(path: string): FreezeManifest {
  return parseFreeze(readFileSync(path, 'utf8'));
}
