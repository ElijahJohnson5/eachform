// New features from blank (ADR-0033) and plans and fixtures the control plane supplies, through
// the engine itself (E3-b absorbed the reference app's shim), driven by the scripted adapter.
import type { CapabilityCatalog } from '@eachform/protocol';
import { digestJson } from '@eachform/protocol';
import { BLANK_BASE } from '@eachform/server/studio';
import type {
  AuthoringConversation,
  AuthoringSave,
  StudioAuthoring,
} from '@eachform/server/studio';
import { describe, expect, it } from 'vitest';

import { createAuthoringEngine } from './engine.ts';
import { checkPlan } from './plan/check.ts';
import { lowerPlan } from './plan/lower.ts';
import { createScriptedAdapter, parseScript } from './scripted-adapter.ts';
import { applySave, readJson } from './test-fixtures.ts';

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference catalog; the engine validates it
const catalog = readJson('contracts/fieldservice.catalog.json') as CapabilityCatalog;
const contract = readJson('contracts/fieldservice.contract.json');
const equipmentFixtures = readJson('previews/equipment-management.preview.json');
const feature = 'studio-tenant-01980000000070008000000000000abc';
const signal = new AbortController().signal;

function engine(): StudioAuthoring {
  return createAuthoringEngine({
    catalog,
    contract,
    plans: [readJson('plans/equipment-management.plan.json')],
    fixtures: [equipmentFixtures],
    adapter: createScriptedAdapter(parseScript(readJson('authoring/new-feature.script.json'))),
  });
}

/** What the control plane supplies a new feature: the provider's sample people, no records. */
const fixtures = {
  ...Object(equipmentFixtures),
  feature,
  description: 'Sample people and page context for a new feature. It has no records yet.',
  records: {},
};

const blank: AuthoringConversation = {
  id: '00000000-0000-4000-8000-0000000000b1',
  tenant: 'tenant-a',
  feature,
  version: 0,
  state: 'open',
  start: 'blank',
  name: 'Loaner tools',
  owner: 'tenant',
  fixtures,
  base: BLANK_BASE,
  installed: null,
  pins: { catalog: digestJson(catalog), contract: digestJson(contract) },
  authorTurns: 0,
  maxAuthorTurns: 20,
  turns: [],
  draft: null,
  candidates: [],
};

async function say(
  authoring: StudioAuthoring,
  conversation: AuthoringConversation,
  message: string,
): Promise<{ next: AuthoringConversation; save: AuthoringSave }> {
  const answer = await authoring.respond({
    conversation,
    message,
    expectedVersion: conversation.version,
    signal,
  });
  if (answer.kind !== 'save') throw new Error(`refused: ${answer.refusal.code}`);
  return { next: applySave(conversation, answer.save), save: answer.save };
}

type View = {
  conversation: { base: unknown; current: boolean };
  notice: string | null;
  installed: unknown;
  turns: { from: string; text: string }[];
  draft: null | {
    version: number;
    preview: { pages: { id: string; navigation: { label: string } | null }[] };
    changes: { kind: string; subject: string }[];
  };
};
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test projection
const view = (authoring: StudioAuthoring, c: AuthoringConversation) => authoring.view(c) as View;

describe('a new feature from blank', () => {
  it('drafts it from nothing, refines the draft and builds it, never naming a base', async () => {
    const authoring = engine();
    const empty = view(authoring, blank);
    expect(empty).toMatchObject({ notice: null, installed: null, draft: null, turns: [] });
    expect(empty.conversation).toMatchObject({ base: null, current: true });

    const first = await say(authoring, blank, 'We need a way to track loaner tools');
    expect(first.save).toMatchObject({
      baseArtifactDigest: null,
      state: 'previewing',
      reply: { kind: 'draft' },
    });
    const drafted = view(authoring, first.next);
    expect(drafted.notice).toBeNull();
    expect(drafted.installed).toBeNull();
    expect(drafted.draft?.preview.pages.map((page) => page.id).toSorted()).toEqual([
      'job-tool-loans',
      'tool-loans',
    ]);
    // Everything is new: the pages, the collection and the permission it uses.
    expect(drafted.draft?.changes).toEqual([
      { kind: 'page_added', subject: 'tool-loans', before: null, after: 'Loaner tools' },
      { kind: 'page_added', subject: 'job-tool-loans', before: null, after: 'Tools on loan' },
      { kind: 'collection_added', subject: 'toolLoans', before: null, after: 'toolLoans' },
      { kind: 'permission_added', subject: 'jobs.read', before: null, after: 'jobs.read' },
    ]);

    // The next turn refines the draft it previewed.
    const second = await say(authoring, first.next, 'Call the link Loaners');
    const refined = view(authoring, second.next);
    expect(refined.draft?.version).toBe(2);
    expect(
      refined.draft?.preview.pages.find((page) => page.id === 'tool-loans')?.navigation?.label,
    ).toBe('Loaners');
    expect(refined.turns.map((turn) => turn.from)).toEqual(['admin', 'studio', 'admin', 'studio']);

    const prepared = authoring.prepareCandidate({ conversation: second.next, draftVersion: 2 });
    if (prepared.kind !== 'build') throw new Error(`refused: ${prepared.refusal.code}`);
    expect(prepared.build).toMatchObject({
      draftVersion: 2,
      planDigest: second.next.draft?.planDigest,
      manifestDigest: second.next.draft?.manifestDigest,
      fixtures: { feature, records: {} },
      source: { feature },
    });
  });

  it('refuses another turn or a build once the feature was published, saying so', async () => {
    const authoring = engine();
    const { next } = await say(authoring, blank, 'We need a way to track loaner tools');
    const published: AuthoringConversation = {
      ...next,
      installed: {
        artifactDigest: `sha256:${'b'.repeat(64)}`,
        version: '1.0.0',
        origin: { kind: 'studio_draft', draftVersion: 1 },
        cause: 'published',
      },
    };
    const answer = await authoring.respond({
      conversation: published,
      message: 'Call the link Loaners',
      expectedVersion: published.version,
      signal,
    });
    expect(answer).toMatchObject({ kind: 'refuse', refusal: { code: 'stale_base' } });
    expect(view(authoring, published).notice).toContain(
      'Loaner tools was published (version 1.0.0)',
    );
    expect(authoring.prepareCandidate({ conversation: published, draftVersion: 1 })).toMatchObject({
      kind: 'refuse',
      refusal: { code: 'stale_base' },
    });
    // Published from this very conversation: said as such, not as something that happened to it.
    const built = {
      id: 'candidate-1',
      draftVersion: 1,
      planDigest: next.draft?.planDigest ?? '',
      manifestDigest: next.draft?.manifestDigest ?? '',
      state: 'ready' as const,
      build: { id: 'build-1', state: 'succeeded' },
      artifactDigest: `sha256:${'b'.repeat(64)}`,
      reportDigest: null,
      offer: 'offer-1',
      code: null,
      reason: null,
      publication: null,
    };
    expect(view(authoring, { ...published, candidates: [built] }).notice).toBe(
      'Loaner tools is published from this conversation (version 1.0.0). To change it further, start a new conversation from the published version.',
    );
  });

  it('builds with the committed sample people when the control plane supplies no fixtures', async () => {
    // No template offered yet: nothing to take sample people from but the host's own fixtures.
    const authoring = engine();
    const { next } = await say(
      authoring,
      { ...blank, fixtures: null },
      'We need a way to track loaner tools',
    );
    const prepared = authoring.prepareCandidate({ conversation: next, draftVersion: 1 });
    if (prepared.kind !== 'build') throw new Error(`refused: ${prepared.refusal.code}`);
    expect(prepared.build.fixtures).toMatchObject({ feature, records: {} });
    expect(Reflect.get(Object(prepared.build.fixtures), 'samples')).toEqual(
      Reflect.get(Object(equipmentFixtures), 'samples'),
    );
  });

  it('refuses a completion rule it could not build, keeping the last draft', async () => {
    // Studio builds lower pages only: a guard would vanish from the revision (fail closed).
    const script = Object(readJson('authoring/new-feature.script.json'));
    const compliance = Object(readJson('plans/compliance/installation-compliance.plan.json'));
    const guarded = createAuthoringEngine({
      catalog,
      contract,
      plans: [],
      fixtures: [equipmentFixtures],
      adapter: createScriptedAdapter(
        parseScript({
          script: 1,
          steps: [
            ...script.steps,
            {
              // The compliance pages, whose job page carries a checker warning (jobId).
              when: { includes: ['inspections'] },
              reply: {
                kind: 'plan',
                message: 'Drafted inspections.',
                patch: [
                  { op: 'replace', path: '/permissions', value: compliance.permissions },
                  { op: 'add', path: '/collections', value: compliance.collections },
                  { op: 'replace', path: '/pages', value: compliance.pages },
                ],
              },
            },
            {
              when: { includes: ['block completing'] },
              reply: {
                kind: 'plan',
                message: 'Added a completion rule.',
                patch: [{ op: 'add', path: '/guards', value: compliance.guards }],
              },
            },
          ],
        }),
      ),
    });
    const first = await say(guarded, blank, 'Track inspections');
    const answer = await guarded.respond({
      conversation: first.next,
      message: 'Block completing jobs without the checklist',
      expectedVersion: first.next.version,
      signal,
    });
    if (answer.kind !== 'save') throw new Error(`refused: ${answer.refusal.code}`);
    expect(answer.save.reply.kind).not.toBe('draft');
    expect(JSON.stringify(answer.save)).toContain('authoring.guards_unavailable');
    // The explanation names the refusal, not the page's warning that comes first.
    expect(JSON.stringify(answer.save.reply)).toContain(
      'final checks (Studio cannot build completion rules (guards) yet)',
    );
    const shown = view(guarded, applySave(first.next, answer.save));
    expect(shown.draft?.version).toBe(1);
    // The administrator reads what happened, that the draft is kept and what to do instead: once.
    expect(shown.turns.at(-1)).toMatchObject({
      text: 'Studio can’t add rules that block an action in the app yet. Your draft is unchanged. Ask your provider to add this rule for you, or ask Studio for a page or a list that tracks it instead.',
      details: [],
    });
  });

  it('admits a turn only on the version the browser saw, and builds nothing without a draft', async () => {
    const authoring = engine();
    const answer = await authoring.respond({
      conversation: blank,
      message: 'We need a way to track loaner tools',
      expectedVersion: 3,
      signal,
    });
    expect(answer).toMatchObject({ kind: 'refuse', refusal: { code: 'stale_draft' } });
    expect(authoring.prepareCandidate({ conversation: blank, draftVersion: 1 })).toMatchObject({
      kind: 'refuse',
      refusal: { code: 'no_draft' },
    });
  });

  it('takes a layout from the region editor as a first draft, and no other edit', () => {
    const authoring = engine();
    const layout = {
      op: 'replaceRegion',
      region: 'job.details.main',
      definition: {
        layout: [{ cells: [{ block: 'jobPhotos' }] }, { cells: [{ block: 'jobSummary' }] }],
      },
    };
    const unnamed = { ...blank, name: null };
    if (!authoring.edit) throw new Error('no edits');
    const answer = authoring.edit({
      conversation: unnamed,
      expectedVersion: 0,
      edit: { ops: { opsVersion: 1, ops: [layout] } },
    });
    if (answer.kind !== 'save') throw new Error(`refused: ${JSON.stringify(answer.refusal)}`);
    const plan = Object(answer.save.draft?.plan);
    expect(plan.feature.description).toBe('Rearranges the job page.');
    expect(Object.keys(plan.regions)).toEqual(['job.details.main']);
    expect(answer.save.turn?.inverse ?? null).toBeNull();
    // Anything else still waits for a first draft from a request.
    const page = authoring.edit({
      conversation: unnamed,
      expectedVersion: 0,
      edit: { ops: { opsVersion: 1, ops: [{ ...layout, definition: null }] } },
    });
    expect(page).toMatchObject({ kind: 'refuse', refusal: { code: 'no_draft' } });
  });

  it('says in plain words why a layout was refused, and what to do instead', () => {
    const authoring = engine();
    if (!authoring.edit) throw new Error('no edits');
    const answer = authoring.edit({
      conversation: { ...blank, name: null },
      expectedVersion: 0,
      edit: {
        ops: {
          opsVersion: 1,
          ops: [
            {
              op: 'replaceRegion',
              region: 'job.details.main',
              definition: {
                layout: [{ cells: [{ block: 'jobPhotos' }] }, { cells: [{ block: 'jobInvoice' }] }],
              },
            },
          ],
        },
      },
    });
    expect(answer).toEqual({
      kind: 'refuse',
      refusal: {
        code: 'edit_refused',
        message:
          'Studio couldn’t make that change. The layout has a card this page doesn’t have. Your draft is unchanged. Arrange the page’s own cards, or choose Usual layout and start again.',
      },
    });
  });
});

function manifestOf(plan: unknown): string {
  const check = checkPlan({ plan, catalog, contract });
  if (!check.plan) throw new Error('reference plan does not check');
  return lowerPlan(check.plan, catalog).manifestDigest;
}

describe('plans and fixtures the control plane supplies', () => {
  it('refines a provider revision from the plan its offer carried, with no plan committed here', () => {
    const plan = readJson('plans/equipment-management.plan.json');
    const offered = createAuthoringEngine({
      catalog,
      contract,
      adapter: createScriptedAdapter(parseScript({ script: 1, steps: [] })),
    });
    const artifactDigest = `sha256:${'a'.repeat(64)}`;
    const conversation: AuthoringConversation = {
      ...blank,
      feature: 'equipment-management',
      start: 'installed',
      owner: 'provider',
      name: null,
      fixtures: { ...Object(equipmentFixtures) },
      base: {
        version: '1.0.0',
        artifactDigest,
        manifestDigest: manifestOf(plan),
        installedAt: '2026-12-04T10:00:00Z',
        origin: { kind: 'provider' },
        plan: Object(plan),
        problem: null,
      },
      installed: {
        artifactDigest,
        version: '1.0.0',
        origin: { kind: 'provider' },
        cause: 'provider_installed',
      },
    };
    const shown = view(offered, conversation);
    expect(shown.notice).toBeNull();
    expect(shown.installed).toMatchObject({ version: '1.0.0' });
    // Without the offered plan the engine has nothing to refine, and says so.
    const unknown = { ...conversation, base: { ...conversation.base, plan: null } };
    expect(view(offered, unknown).notice).toContain('not available to Studio');
  });
});
