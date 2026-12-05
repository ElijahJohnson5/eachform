// Refining a revision published from Studio (ADR-0025): the engine verifies the saved plan the
// control plane returns (digest, pins, checks, re-lowered manifest) before it refines or builds it,
// and names what changed when the installation moved on.
import { digestJson } from '@eachform/protocol';
import type { AuthoringConversation, StudioAuthoring } from '@eachform/server/studio';
import { describe, expect, it } from 'vitest';

import { describeChange } from './base.ts';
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
const PUBLISHED = `sha256:${'5'.repeat(64)}`;
const FIRST = '00000000-0000-4000-8000-0000000000f1';

const engineOf = () =>
  createAuthoringEngine({
    catalog,
    contract,
    plans,
    fixtures,
    adapter: createScriptedAdapter(parseScript(demoScript)),
  });

async function say(engine: StudioAuthoring, conversation: AuthoringConversation, message: string) {
  const answer = await engine.respond({
    conversation,
    message,
    expectedVersion: conversation.version,
    signal,
  });
  if (answer.kind !== 'save') throw new Error(`${answer.refusal.code}: ${answer.refusal.message}`);
  return applySave(conversation, answer.save);
}

/** A fresh conversation on the revision built from the demo's first draft, as published. */
async function onPublished(engine: StudioAuthoring): Promise<AuthoringConversation> {
  const asked = await say(
    engine,
    conversationFor('equipment-management', 0),
    'Add a page that lists all out of service equipment for the shop leads.',
  );
  const { draft } = await say(engine, asked, 'supervisor');
  if (!draft) throw new Error('no draft');
  const fresh = conversationFor('equipment-management', 0);
  return {
    ...fresh,
    id: '00000000-0000-4000-8000-000000000002',
    base: {
      version: '1.1.0',
      artifactDigest: PUBLISHED,
      manifestDigest: draft.manifestDigest,
      installedAt: '2026-12-04T11:00:00Z',
      origin: {
        kind: 'studio_draft',
        conversation: FIRST,
        draftVersion: draft.version,
        planDigest: draft.planDigest,
        manifestDigest: draft.manifestDigest,
      },
      plan: draft.plan,
      problem: null,
    },
    installed: installedAs(PUBLISHED, {
      version: '1.1.0',
      origin: { kind: 'studio_draft', draftVersion: draft.version },
      cause: 'published',
    }),
  };
}

const refusalOf = (engine: StudioAuthoring, conversation: AuthoringConversation) =>
  engine.respond({ conversation, message: 'anything', expectedVersion: 0, signal });

describe('a Studio-published base', () => {
  it('is refined from its verified saved plan, keeping the first change, and builds', async () => {
    const engine = engineOf();
    const published = await onPublished(engine);
    const view = engine.view(published);
    expect(view['notice']).toBeNull();
    expect(view['conversation']).toMatchObject({
      base: { version: '1.1.0', origin: { kind: 'studio_draft', draftVersion: 1 } },
      current: true,
    });
    expect(JSON.stringify(view['conversation'])).not.toContain('"plan"');
    expect(view['installed']).toMatchObject({ version: '1.1.0' });

    const refined = await say(
      engine,
      published,
      'Change the navigation label to Shop: out of service and show the serial number first.',
    );
    const page = Reflect.get(
      Object(Reflect.get(refined.draft?.plan ?? {}, 'pages')),
      'equipment-out-of-service',
    );
    // The first customization (the page) is kept; the refinement changed its navigation label.
    expect(page).toMatchObject({
      title: 'Out-of-service equipment',
      navigation: { label: 'Shop: out of service' },
    });
    const prepared = engine.prepareCandidate({ conversation: refined, draftVersion: 1 });
    expect(prepared).toMatchObject({ kind: 'build', build: { baseArtifactDigest: PUBLISHED } });
  });

  it('refuses a missing, mismatched or differently pinned plan, and passes on the control plane’s reason', async () => {
    const engine = engineOf();
    const published = await onPublished(engine);
    const { base } = published;
    if (base.origin.kind !== 'studio_draft' || !base.plan) throw new Error('not studio');
    const tampered = {
      ...base.plan,
      feature: { ...Object(base.plan['feature']), version: '1.1.1' },
    };
    const otherPins = {
      ...base.plan,
      pins: { ...Object(base.plan['pins']), catalog: `sha256:${'9'.repeat(64)}` },
    };
    const cases: [AuthoringConversation['base'], string, string][] = [
      [
        { ...base, plan: null },
        'base_missing',
        'Studio cannot refine revision 1.1.0 (your Studio draft 1) of equipment-management: the saved plan of your Studio draft 1 is not on record. Nothing was changed and your installed revision keeps running. Restore a revision your provider published, or ask your FieldOps provider to publish this change as a revision, then start a new conversation.',
      ],
      [
        { ...base, plan: tampered },
        'base_mismatch',
        'Studio cannot refine revision 1.1.0 (your Studio draft 1) of equipment-management: the saved plan of your Studio draft 1 does not match the installed build (plan digest). Nothing was changed and your installed revision keeps running. Studio does not rebuild or move a revision by itself; ask your FieldOps provider to check it.',
      ],
      [
        // A plan that has its recorded digest but does not lower to the installed manifest.
        { ...base, plan: tampered, origin: { ...base.origin, planDigest: digestJson(tampered) } },
        'base_mismatch',
        'Studio cannot refine revision 1.1.0 (your Studio draft 1) of equipment-management: the saved plan of your Studio draft 1 does not match the installed build (manifest digest). Nothing was changed and your installed revision keeps running. Studio does not rebuild or move a revision by itself; ask your FieldOps provider to check it.',
      ],
      [
        { ...base, plan: otherPins, origin: { ...base.origin, planDigest: digestJson(otherPins) } },
        'base_pins_changed',
        'Revision 1.1.0 (your Studio draft 1) of equipment-management was written for an earlier version of what FieldOps offers features, so Studio cannot refine it as it is. Nothing was changed and it keeps running. Ask your FieldOps provider for a revision of the current version, or restore one, then start a new conversation.',
      ],
      [
        {
          ...base,
          plan: null,
          problem: { code: 'base_mismatch', message: 'From the control plane.' },
        },
        'base_mismatch',
        'From the control plane.',
      ],
    ];
    for (const [changed, code, message] of cases) {
      const conversation = { ...published, base: changed };
      // oxlint-disable-next-line no-await-in-loop -- one case at a time
      expect(await refusalOf(engine, conversation)).toEqual({
        kind: 'refuse',
        refusal: { code, message },
      });
      expect(engine.view(conversation)['notice']).toBe(message);
      expect(engine.view(conversation)['installed']).toBeNull();
    }
  });

  it('names the change when the installation moved on', async () => {
    const engine = engineOf();
    const published = await onPublished(engine);
    const restored = {
      ...published,
      installed: installedAs(`sha256:${'1'.repeat(64)}`, { cause: 'restored' }),
    };
    const answer = await refusalOf(engine, restored);
    expect(answer).toMatchObject({ kind: 'refuse', refusal: { code: 'stale_base' } });
    expect(answer.kind === 'refuse' ? answer.refusal.message : '').toContain(
      'changed after this conversation started from revision 1.1.0 (your Studio draft 1): revision 1.0.0 was restored.',
    );
    expect(describeChange(null)).toBe('it is no longer installed');
    const draft2 = { kind: 'studio_draft', draftVersion: 2 } as const;
    expect(
      describeChange(
        installedAs(PUBLISHED, { version: '1.2.0', origin: draft2, cause: 'published' }),
      ),
    ).toBe('revision 1.2.0 (your Studio draft 2) was published');
    expect(describeChange(installedAs(PUBLISHED, { cause: 'provider_restored' }))).toBe(
      'revision 1.0.0 was restored by your provider',
    );
    expect(describeChange(installedAs(PUBLISHED))).toBe(
      'revision 1.0.0 was installed by your provider',
    );
  });
});
