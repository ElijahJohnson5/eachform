// The build input of a saved Studio draft (ADR-0024), on the reference app with the scripted adapter.
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { digestJson } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import type { AuthoringConversation, StudioAuthoring } from '@eachform/server/studio';
import { describe, expect, it } from 'vitest';

import { checkPlan } from '../plan/check.ts';
import { lowerPlan } from '../plan/lower.ts';
import { loweredSource } from '../plan/lowered-bundle.ts';
import { buildSourceBundle } from '../source-bundle.ts';
import { createAuthoringEngine } from './engine.ts';
import { createScriptedAdapter, parseScript } from './scripted-adapter.ts';
import {
  applySave,
  catalog,
  contract,
  conversationFor,
  demoScript,
  fixtures,
  installedAs,
  plans,
} from './test-fixtures.ts';

const signal = new AbortController().signal;

async function say(
  engine: StudioAuthoring,
  conversation: AuthoringConversation,
  message: string,
): Promise<AuthoringConversation> {
  const answer = await engine.respond({
    conversation,
    message,
    expectedVersion: conversation.version,
    signal,
  });
  if (answer.kind !== 'save') throw new Error(answer.refusal.code);
  return applySave(conversation, answer.save);
}

async function drafted(engine: StudioAuthoring): Promise<AuthoringConversation> {
  const asked = await say(
    engine,
    conversationFor('equipment-management', 0),
    'Add a page that lists all out of service equipment for the shop leads.',
  );
  return say(engine, asked, 'supervisor');
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const engineOf = () =>
  createAuthoringEngine({
    catalog,
    contract,
    plans,
    fixtures,
    adapter: createScriptedAdapter(parseScript(demoScript)),
  });

describe('a lowered plan as a source bundle', () => {
  it('is byte for byte what feature push packs from the plan build output', async () => {
    const check = checkPlan({ plan: plans[0], catalog, contract });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checkPlan validated it
    const lowered = lowerPlan(check.plan as FeaturePlan, catalog as CapabilityCatalog);
    const dir = await mkdtemp(join(tmpdir(), 'eachform-lowered-'));
    try {
      await Promise.all(
        lowered.files.map((file) => mkdir(dirname(join(dir, file.path)), { recursive: true })),
      );
      await Promise.all(
        lowered.files.map((file) => writeFile(join(dir, file.path), file.text, 'utf8')),
      );
      const pushed = buildSourceBundle(dir);
      const source = loweredSource(lowered);
      expect(source.bundle).toEqual(pushed.bundle);
      expect(source.sourceDigest).toBe(digestJson(pushed.bundle));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('preparing a draft build', () => {
  it('re-checks and lowers the exact saved draft with every digest pinned', async () => {
    const engine = engineOf();
    const conversation = await drafted(engine);
    const draft = conversation.draft;
    if (!draft) throw new Error('no draft');
    const answer = engine.prepareCandidate({ conversation, draftVersion: draft.version });
    if (answer.kind !== 'build') throw new Error(answer.refusal.code);
    const { build } = answer;
    expect(build).toMatchObject({
      draftVersion: 1,
      planDigest: draft.planDigest,
      manifestDigest: draft.manifestDigest,
      baseArtifactDigest: conversation.base.artifactDigest,
      catalogDigest: digestJson(catalog),
      contractDigest: digestJson(contract),
      fixtures: { fixtures: 1, feature: 'equipment-management' },
    });
    const files = build.source['files'];
    if (!isRecord(files)) throw new Error('no files');
    const encoded = files['manifest.json'];
    const manifest: unknown = JSON.parse(
      Buffer.from(typeof encoded === 'string' ? encoded : '', 'base64').toString(),
    );
    expect(digestJson(manifest)).toBe(draft.manifestDigest);
    expect(Object.keys(files)).toContain('pages/equipment-out-of-service.json');
    expect(Object.keys(files).some((path) => path.startsWith('hooks/'))).toBe(false);
  });

  it('refuses a stale draft, a moved base, other pins and a tampered draft before sending', async () => {
    const engine = engineOf();
    const conversation = await drafted(engine);
    const draft = conversation.draft;
    if (!draft) throw new Error('no draft');
    const code = (input: AuthoringConversation, version = draft.version) => {
      const answer = engine.prepareCandidate({ conversation: input, draftVersion: version });
      return answer.kind === 'refuse' ? answer.refusal.code : 'build';
    };
    expect(code(conversationFor('equipment-management', 0), 1)).toBe('no_draft');
    expect(code(conversation, 2)).toBe('stale_draft');
    expect(code({ ...conversation, installed: null })).toBe('stale_base');
    expect(code({ ...conversation, installed: installedAs(`sha256:${'b'.repeat(64)}`) })).toBe(
      'stale_base',
    );
    expect(
      code({
        ...conversation,
        pins: { ...conversation.pins, catalog: `sha256:${'c'.repeat(64)}` },
      }),
    ).toBe('stale_catalog');
    expect(
      code({ ...conversation, draft: { ...draft, manifestDigest: `sha256:${'d'.repeat(64)}` } }),
    ).toBe('draft_changed');
    expect(code({ ...conversation, draft: { ...draft, plan: { feature: 7 } } })).toBe(
      'draft_invalid',
    );
    expect(
      code({
        ...conversation,
        base: { ...conversation.base, manifestDigest: `sha256:${'e'.repeat(64)}` },
      }),
    ).toBe('base_unknown');
  });

  it('shows the conversation builds in the view', async () => {
    const engine = engineOf();
    const conversation = await drafted(engine);
    expect(engine.view({ ...conversation, candidates: [] })['candidates']).toEqual([]);
  });
});
