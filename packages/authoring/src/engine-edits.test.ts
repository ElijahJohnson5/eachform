// Direct edits, undo, rebasing a turn whose save lost compare-and-set, streamed provisional
// batches and saved versions (experience plan §8.4-§8.5, ADR-0029), through the engine with the
// scripted tool loop on the reference app's Equipment management.
import type {
  AuthoringConversation,
  AuthoringSave,
  StudioAuthoring,
} from '@eachform/server/studio';
import type { AuthoringStreamEvent } from '@eachform/server/studio';
import { describe, expect, it } from 'vitest';

import { DRAFT_MOVED } from './engine-turns.ts';
import { createAuthoringEngine } from './engine.ts';
import { REBASED_NOTE } from './ops/rebase.ts';
import type { DraftOutline } from './outline.ts';
import { createScriptedAdapter, parseScript } from './scripted-adapter.ts';
import {
  applySave,
  catalog,
  contract,
  conversationFor,
  demoScript,
  fixtures,
  plans,
} from './test-fixtures.ts';

const signal = new AbortController().signal;
const PAGE = 'equipment-out-of-service';
let ids = 0;
const nextId = (): string => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, '0')}`;

const engineOf = (): StudioAuthoring =>
  createAuthoringEngine({
    catalog,
    contract,
    plans,
    fixtures,
    adapter: createScriptedAdapter(parseScript(demoScript)),
  });

type View = {
  turns: { from: string; kind: string; text: string; changes: string[]; turnId: string | null }[];
  draft: null | {
    version: number;
    planDigest: string;
    outline: DraftOutline;
    preview: { pages: { id: string; title: string }[] };
  };
  undo: null | { turnId: string; changes: string[] };
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test projection
const view = (engine: StudioAuthoring, c: AuthoringConversation) => engine.view(c) as View;

/** Stored saves by turn id: what the control plane keeps for undo. */
const saves = new Map<string, AuthoringSave>();

async function say(engine: StudioAuthoring, conversation: AuthoringConversation, message: string) {
  const answer = await engine.respond({
    conversation,
    message,
    expectedVersion: conversation.version,
    signal,
  });
  if (answer.kind !== 'save') throw new Error(`refused: ${answer.refusal.code}`);
  const turnId = nextId();
  saves.set(turnId, answer.save);
  return applySave(conversation, answer.save, turnId);
}

/** The conversation with the demo's first draft (the out-of-service page). */
async function drafted(engine: StudioAuthoring): Promise<AuthoringConversation> {
  const asked = await say(
    engine,
    conversationFor('equipment-management', 0),
    'Add a page that lists all out of service equipment for the shop leads.',
  );
  return say(engine, asked, 'supervisor');
}

function edit(
  engine: StudioAuthoring,
  conversation: AuthoringConversation,
  ops: unknown[],
  expectedVersion = conversation.version,
) {
  if (!engine.edit) throw new Error('no edits');
  return engine.edit({ conversation, expectedVersion, edit: { ops: { opsVersion: 1, ops } } });
}

function saved(answer: ReturnType<NonNullable<StudioAuthoring['edit']>>): AuthoringSave {
  if (answer.kind !== 'save')
    throw new Error(`refused: ${answer.refusal.code}: ${answer.refusal.message}`);
  return answer.save;
}

function record(conversation: AuthoringConversation, save: AuthoringSave) {
  const turnId = nextId();
  saves.set(turnId, save);
  return applySave(conversation, save, turnId);
}

describe('direct edits', () => {
  it('renames, hides a field and undoes, each a saved turn without a model call', async () => {
    const engine = engineOf();
    let conversation = await drafted(engine);
    const outline = view(engine, conversation).draft?.outline;
    const page = outline?.pages.find((item) => item.id === PAGE);
    expect(page?.title).toBe('Out-of-service equipment');
    expect(page?.views[0]?.fields.map((field) => field.key)).toEqual([
      'field:name',
      'field:serial',
      'field:jobId',
      'field:notes',
    ]);
    expect(outline?.roles.map((role) => role.value)).toEqual(
      expect.arrayContaining(['supervisor', 'admin']),
    );
    // A role reads as its short name; what it may do is its description.
    expect(outline?.roles.find((role) => role.value === 'admin')).toEqual({
      value: 'admin',
      label: 'Organization administrator',
      description:
        'Organization administrator: everything a supervisor can do, plus Studio and settings.',
    });

    const renamed = saved(
      edit(engine, conversation, [{ op: 'setPageTitle', page: PAGE, title: 'Broken equipment' }]),
    );
    expect(renamed).toMatchObject({
      message: null,
      state: 'previewing',
      reply: {
        kind: 'edit',
        body: { text: 'You renamed the page “Out-of-service equipment” to “Broken equipment”' },
      },
      turn: { kind: 'edit', undoes: null },
    });
    expect(renamed.turn?.inverse).not.toBeNull();
    conversation = record(conversation, renamed);
    expect(conversation.authorTurns).toBe(2); // edits are not requests

    const view0 = page?.views[0];
    if (!view0) throw new Error('no view');
    const hidden = saved(
      edit(engine, conversation, [
        {
          op: 'setViewFields',
          page: PAGE,
          view: view0.id,
          fields: view0.fields
            .filter((field) => field.key !== 'field:notes')
            .map((field) => field.entry),
        },
      ]),
    );
    conversation = record(conversation, hidden);
    let shown = view(engine, conversation);
    expect(shown.turns.at(-1)).toMatchObject({ from: 'admin', kind: 'edit' });
    expect(shown.turns.at(-1)?.text).toMatch(/^You /);
    expect(shown.draft?.outline.pages.find((item) => item.id === PAGE)?.views[0]?.hidden).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: 'field:notes', label: 'Notes' })]),
    );
    const target = shown.undo;
    expect(target?.changes).toEqual(hidden.turn?.changes);

    if (!engine.edit || !target) throw new Error('no undo');
    const undone = saved(
      engine.edit({
        conversation,
        expectedVersion: conversation.version,
        edit: {
          undo: {
            turnId: target.turnId,
            inverse: saves.get(target.turnId)?.turn?.inverse ?? [],
            changes: target.changes,
          },
        },
      }),
    );
    expect(undone.reply.body).toMatchObject({ undoes: target.turnId });
    expect(undone.reply.body['text']).toMatch(/^You undid: /);
    conversation = record(conversation, undone);
    shown = view(engine, conversation);
    expect(
      shown.draft?.outline.pages
        .find((item) => item.id === PAGE)
        ?.views[0]?.fields.map((f) => f.key),
    ).toContain('field:notes');
    // The next Undo takes back the rename (the hide was undone).
    expect(shown.undo?.changes).toEqual(renamed.turn?.changes);
    expect(shown.draft?.preview.pages.find((item) => item.id === PAGE)?.title).toBe(
      'Broken equipment',
    );
  });

  it('words an edit that is not a verb as it is (a list’s new order)', async () => {
    const engine = engineOf();
    const conversation = await drafted(engine);
    const list = view(engine, conversation).draft?.outline.pages.find((item) => item.id === PAGE)
      ?.views[0];
    if (!list?.order) throw new Error('no list order');
    const sorted = saved(
      edit(engine, conversation, [
        {
          op: 'setViewFilter',
          page: PAGE,
          view: list.id,
          where: list.order.where,
          sort: { field: 'name', direction: 'asc' },
        },
      ]),
    );
    expect(sorted.reply.body['text']).toMatch(/^[A-Z].* now sorts by “Name”, A to Z$/);
    expect(sorted.reply.body['text']).not.toMatch(/^You /);
  });

  it('re-applies an edit made on an older version, and refuses one that no longer applies', async () => {
    const engine = engineOf();
    let conversation = await drafted(engine);
    const older = conversation.version;
    conversation = record(
      conversation,
      saved(edit(engine, conversation, [{ op: 'setPageTitle', page: PAGE, title: 'Broken' }])),
    );
    const late = saved(
      edit(
        engine,
        conversation,
        [{ op: 'setNavigation', page: PAGE, navigation: { label: 'Broken kit', order: 22 } }],
        older,
      ),
    );
    expect(late.expectedVersion).toBe(conversation.version);
    expect(late.turn?.changes.at(-1)).toBe(REBASED_NOTE);

    conversation = record(
      conversation,
      saved(edit(engine, conversation, [{ op: 'removePage', page: PAGE }])),
    );
    const gone = edit(
      engine,
      conversation,
      [{ op: 'setPageTitle', page: PAGE, title: 'X' }],
      older,
    );
    expect(gone).toMatchObject({
      kind: 'refuse',
      refusal: {
        code: 'edit_refused',
        message: expect.stringMatching(
          /^Studio couldn’t make that change\. .+ Your draft is unchanged\.$/,
        ),
      },
    });
  });

  it('refuses an edit before there is a draft, and an edit that does not parse', async () => {
    const engine = engineOf();
    const fresh = conversationFor('equipment-management', 0);
    // An installed revision is a draft to edit; a batch that does not parse is not.
    expect(edit(engine, fresh, [{ op: 'nonsense' }])).toMatchObject({
      kind: 'refuse',
      refusal: { code: 'edit_invalid' },
    });
  });

  it('raises the feature and changed collection versions over the published revision', async () => {
    const engine = engineOf();
    const conversation = conversationFor('equipment-management', 0);
    const added = saved(
      edit(engine, conversation, [
        {
          op: 'addField',
          collection: 'equipment',
          field: 'assetTag',
          label: 'Asset tag',
          schema: { type: 'string', maxLength: 40 },
          showIn: [{ page: 'job-equipment', view: 'items' }],
        },
      ]),
    );
    const plan = Object(added.draft?.plan);
    expect(plan.feature.version).toBe('1.1.0');
    expect(plan.collections.equipment.version).toBe(2);
    expect(added.turn?.changes.join('\n')).toMatch(/Asset tag/);
  });
});

describe('model turns', () => {
  it('streams each applied batch as provisional before the save', async () => {
    const engine = engineOf();
    const asked = await say(
      engine,
      conversationFor('equipment-management', 0),
      'Add a page that lists all out of service equipment for the shop leads.',
    );
    const events: AuthoringStreamEvent[] = [];
    const answer = await engine.respond({
      conversation: asked,
      message: 'supervisor',
      expectedVersion: asked.version,
      signal,
      onEvent: (event) => events.push(event),
    });
    expect(events.map((event) => event.kind)).toContain('status');
    const ops = events.filter((event) => event.kind === 'ops');
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      lines: expect.arrayContaining([expect.stringMatching(/page/)]),
    });
    expect(ops[0] && 'preview' in ops[0] && ops[0].preview).toBeTruthy();
    expect(answer).toMatchObject({ kind: 'save', save: { turn: { kind: 'model' } } });
  });

  it('re-applies a turn onto a draft that moved while it ran, or says the draft changed', async () => {
    const demo = Object(demoScript);
    const engine = createAuthoringEngine({
      catalog,
      contract,
      plans,
      fixtures,
      adapter: createScriptedAdapter(
        parseScript({
          script: 1,
          steps: [
            {
              when: { includes: ['Shop label'] },
              tools: [
                {
                  name: 'plan_apply',
                  input: {
                    ops: [
                      { op: 'setNavigation', page: PAGE, navigation: { label: 'Shop', order: 22 } },
                    ],
                    reason: 'label',
                  },
                },
                { name: 'finish', input: { summary: 'Renamed the link.', notes: [] } },
              ],
            },
            ...demo.steps,
          ],
        }),
      ),
    });
    const conversation = await drafted(engine);
    const answer = await engine.respond({
      conversation,
      message: 'Shop label please',
      expectedVersion: conversation.version,
      signal,
    });
    if (answer.kind !== 'save' || !engine.rebase) throw new Error('no save');
    // Meanwhile, another window renamed the page.
    const moved = record(
      conversation,
      saved(edit(engine, conversation, [{ op: 'setPageTitle', page: PAGE, title: 'Broken' }])),
    );
    const rebased = engine.rebase({ conversation: moved, save: answer.save });
    if (rebased.kind !== 'save') throw new Error(rebased.refusal.message);
    expect(rebased.save.expectedVersion).toBe(moved.version);
    expect(rebased.save.turn?.changes.at(-1)).toBe(REBASED_NOTE);
    const plan = Object(rebased.save.draft?.plan);
    expect(plan.pages[PAGE].title).toBe('Broken');
    expect(plan.pages[PAGE].navigation.label).toBe('Shop');

    // Another window removed the page the turn changed: the turn does not apply any more.
    const removed = record(
      conversation,
      saved(edit(engine, conversation, [{ op: 'removePage', page: PAGE }])),
    );
    expect(engine.rebase({ conversation: removed, save: answer.save })).toEqual({
      kind: 'refuse',
      refusal: { code: 'draft_moved', message: DRAFT_MOVED },
    });
  });

  it('never re-applies a whole-plan rewrite over another window’s change', async () => {
    const engine = engineOf();
    const conversation = await drafted(engine);
    const answer = await engine.respond({
      conversation,
      message:
        'Change the navigation label to Shop: out of service and show the serial number first.',
      expectedVersion: conversation.version,
      signal,
    });
    if (answer.kind !== 'save' || !engine.rebase) throw new Error('no save');
    const moved = record(
      conversation,
      saved(edit(engine, conversation, [{ op: 'setPageTitle', page: PAGE, title: 'Broken' }])),
    );
    expect(engine.rebase({ conversation: moved, save: answer.save })).toMatchObject({
      kind: 'refuse',
      refusal: { code: 'draft_moved' },
    });
  });

  it('keeps the single-shot path as a fallback, its draft one whole-plan batch', async () => {
    const engine = createAuthoringEngine({
      catalog,
      contract,
      plans,
      fixtures,
      adapter: createScriptedAdapter(parseScript(demoScript)),
      mode: 'single-shot',
    });
    const conversation = await drafted(engine);
    const last = saves.get([...saves.keys()].at(-1) ?? '');
    expect(last?.turn?.batches).toEqual([
      { opsVersion: 1, ops: [expect.objectContaining({ op: 'replacePlan' })] },
    ]);
    expect(view(engine, conversation).draft?.version).toBe(1);
    // A refinement patches the saved draft, which is stored normalized.
    const refined = await say(
      engine,
      conversation,
      'Change the navigation label to Shop: out of service and show the serial number first.',
    );
    expect(view(engine, refined).turns.at(-1)?.kind).toBe('draft');
    expect(view(engine, refined).draft?.version).toBe(2);
  });
});
