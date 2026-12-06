// The authoring engine on the reference app, driven by the scripted adapter (ADR-0023).
import type { AuthoringConversation, StudioAuthoring } from '@eachform/server/studio';
import { describe, expect, it } from 'vitest';

import { AdapterUnavailableError } from './adapter.ts';
import type { AuthoringAdapter } from './adapter.ts';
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

function engineWith(adapter: AuthoringAdapter = createScriptedAdapter(parseScript(demoScript))) {
  return createAuthoringEngine({
    catalog,
    contract,
    plans,
    fixtures,
    adapter,
    provider: 'FieldOps',
  });
}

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
  if (answer.kind !== 'save') throw new Error(`refused: ${answer.refusal.code}`);
  return applySave(conversation, answer.save);
}

type View = {
  conversation: { state: string; version: number; turnsLeft: number };
  notice: string | null;
  turns: {
    from: string;
    kind: string;
    text: string;
    options: { value: string }[];
    technical?: string[];
  }[];
  draft: null | {
    version: number;
    preview: {
      pages: { id: string; audience: string[] | null; navigation: { label: string } | null }[];
    };
    review: { pages: { id: string }[]; uses: { resources: string[]; actions: string[] } };
    changes: { kind: string; subject: string; after: unknown }[];
  };
};
const view = (engine: StudioAuthoring, conversation: AuthoringConversation): View =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test projection
  engine.view(conversation) as unknown as View;

describe('the authoring engine on FieldOps', () => {
  it('clarifies the role, previews a draft, refines it and keeps it on an unsupported request', async () => {
    const engine = engineWith();
    let conversation = conversationFor('equipment-management', 0);

    conversation = await say(
      engine,
      conversation,
      'Add a page that lists all out of service equipment for the shop leads.',
    );
    let shown = view(engine, conversation);
    expect(shown.conversation.state).toBe('clarifying');
    expect(shown.draft).toBeNull();
    expect(shown.turns.at(-1)?.kind).toBe('clarification');
    expect(shown.turns.at(-1)?.options.map((option) => option.value)).toEqual([
      'supervisor',
      'admin',
    ]);

    conversation = await say(engine, conversation, 'supervisor');
    shown = view(engine, conversation);
    expect(shown.conversation.state).toBe('previewing');
    expect(shown.draft?.version).toBe(1);
    const page = shown.draft?.preview.pages.find((p) => p.id === 'equipment-out-of-service');
    expect(page?.audience).toEqual(['supervisor']);
    expect(shown.draft?.changes.map((change) => change.kind)).toEqual(['version', 'page_added']);

    conversation = await say(
      engine,
      conversation,
      'Change the navigation label to Shop: out of service and show the serial number first.',
    );
    shown = view(engine, conversation);
    expect(shown.draft?.version).toBe(2);
    expect(
      shown.draft?.preview.pages.find((p) => p.id === 'equipment-out-of-service')?.navigation
        ?.label,
    ).toBe('Shop: out of service');

    const before = conversation.draft;
    conversation = await say(engine, conversation, 'Can supervisors text the customer from it?');
    shown = view(engine, conversation);
    expect(shown.turns.at(-1)?.kind).toBe('unsupported');
    expect(shown.conversation.state).toBe('previewing');
    expect(conversation.draft).toEqual(before);
  });

  it('refines Customer Issue Tracking through the same adapter and checker', async () => {
    const engine = engineWith();
    const conversation = await say(
      engine,
      conversationFor('customer-issue-tracking', 1),
      'Show open high severity issues first in the issue queue.',
    );
    const shown = view(engine, conversation);
    expect(shown.turns.at(-1)?.kind).toBe('draft');
    expect(shown.draft?.changes.map((change) => change.kind)).toEqual(['version', 'page_layout']);
  });

  it('keeps the last valid draft when the model output stays invalid', async () => {
    const invalid = parseScript({
      script: 1,
      steps: [0, 1, 2].map((attempt) => ({
        when: { includes: ['broken'], attempt },
        reply: { raw: { kind: 'plan', message: 7 } },
      })),
    });
    const engine = createAuthoringEngine({
      catalog,
      contract,
      plans,
      fixtures,
      adapter: createScriptedAdapter(invalid),
      mode: 'single-shot',
    });
    const conversation = await say(engine, conversationFor('equipment-management', 0), 'broken');
    expect(conversation.draft).toBeNull();
    const shown = view(engine, conversation);
    expect(shown.turns.at(-1)?.kind).toBe('invalid');
    expect(shown.turns.at(-1)?.text).toBe(
      'Studio couldn’t turn that request into a change. Your draft is unchanged. Try asking for it another way, or one part at a time.',
    );
    expect(shown.turns.at(-1)?.technical?.[0]).toMatch(/not in a form it can use after 3 attempts/);
  });

  it('feeds checker diagnostics back and refuses after the bounded repairs', async () => {
    let calls = 0;
    const fedBack: string[] = [];
    const adapter: AuthoringAdapter = {
      name: 'test',
      propose(request) {
        calls += 1;
        const plan = structuredClone(Reflect.get(request.brief.document['base'] ?? {}, 'plan'));
        plan.pages.equipment.audience = { roles: ['shop_lead'] };
        fedBack.push(...(request.repairs.at(-1)?.problems ?? []));
        return Promise.resolve({
          kind: 'plan',
          message: 'Draft.',
          about: 'none',
          options: [],
          planJson: JSON.stringify(plan),
          notes: [],
        });
      },
    };
    const engine = engineWith(adapter);
    const conversation = await say(engine, conversationFor('equipment-management', 0), 'go');
    expect(calls).toBe(3);
    expect(fedBack.join('\n')).toMatch(/plan\.audience\.unknown_role/);
    expect(conversation.draft).toBeNull();
    const said = view(engine, conversation).turns.at(-1);
    // The administrator reads a plain sentence; the precise problem stays under Technical details.
    expect(said?.text).toBe(
      'The change shows a page to a role FieldOps doesn’t have. Your draft is unchanged. Say who the page is for using one of the app’s roles.',
    );
    expect(said?.text).not.toMatch(/`|shop_lead/);
    expect(said?.technical?.join('\n')).toMatch(
      /did not pass the plan checks after 3 attempts \(`shop_lead` is not a role of this app/,
    );
  });

  it('refuses stale drafts, stale bases and exhausted conversations before asking the model', async () => {
    let calls = 0;
    const adapter: AuthoringAdapter = {
      name: 'test',
      propose() {
        calls += 1;
        return Promise.reject(new Error('not called'));
      },
    };
    const engine = engineWith(adapter);
    const fresh = conversationFor('equipment-management', 0);
    const ask = (conversation: AuthoringConversation, expectedVersion = conversation.version) =>
      engine.respond({ conversation, message: 'hello', expectedVersion, signal });

    expect(await ask({ ...fresh, version: 3 }, 2)).toMatchObject({
      kind: 'refuse',
      refusal: { code: 'stale_draft' },
    });
    expect(
      await ask({ ...fresh, installed: installedAs(`sha256:${'b'.repeat(64)}`) }),
    ).toMatchObject({ kind: 'refuse', refusal: { code: 'stale_base' } });
    expect(await ask({ ...fresh, installed: null })).toMatchObject({
      refusal: { code: 'not_installed' },
    });
    expect(await ask({ ...fresh, authorTurns: 20 })).toMatchObject({
      refusal: { code: 'turn_limit' },
    });
    expect(
      await ask({ ...fresh, base: { ...fresh.base, manifestDigest: `sha256:${'c'.repeat(64)}` } }),
    ).toMatchObject({ refusal: { code: 'base_unknown' } });
    expect(calls).toBe(0);
  });

  it('explains an unavailable model without changing the draft', async () => {
    const engine = engineWith({
      name: 'test',
      propose: () => Promise.reject(new TypeError('timeout')),
    });
    const conversation = await say(engine, conversationFor('equipment-management', 0), 'hello');
    expect(conversation.draft).toBeNull();
    const said = view(engine, conversation).turns.at(-1);
    expect(said?.text).toBe(
      'Studio didn’t get an answer this time. Your draft is unchanged. Try again in a moment.',
    );
    expect(said?.technical?.[0]).toMatch(/authoring model did not answer \(TypeError\)/);
  });

  it("shows an adapter's safe description of why the model did not answer", async () => {
    const engine = engineWith({
      name: 'test',
      propose: () => Promise.reject(new AdapterUnavailableError('the provider answered HTTP 404')),
    });
    const conversation = await say(engine, conversationFor('equipment-management', 0), 'hello');
    expect(conversation.draft).toBeNull();
    expect(view(engine, conversation).turns.at(-1)?.technical?.[0]).toMatch(
      /authoring model did not answer \(the provider answered HTTP 404\)/,
    );
  });
});
