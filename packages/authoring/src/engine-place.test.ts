// "Add something here" (Studio opened from a job page): the engine offers the catalog's
// authorable slots as places, carries the admin's place into the tool brief, and the draft puts a
// panel in that slot.
import type { CapabilityCatalog } from '@eachform/protocol';
import { digestJson } from '@eachform/protocol';
import { BLANK_BASE } from '@eachform/server/studio';
import type { AuthoringConversation, StudioAuthoring } from '@eachform/server/studio';
import { describe, expect, it } from 'vitest';

import { createAuthoringEngine } from './engine.ts';
import { loadAnswers } from './evals/cases.ts';
import { createScriptedAdapter, parseScript } from './scripted-adapter.ts';
import { applySave, readJson } from './test-fixtures.ts';

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference catalog; the engine validates it
const catalog = readJson('contracts/fieldservice.catalog.json') as CapabilityCatalog;
const contract = readJson('contracts/fieldservice.contract.json');
const feature = 'studio-tenant-01980000000070008000000000000abd';
const SLOT = 'job.details.sidebar';
const signal = new AbortController().signal;

/** The eval's scripted batch for "add equipment here", answered only in the job sidebar. */
function engine(): StudioAuthoring {
  const answer = loadAnswers().get('place-create-equipment-here');
  const batches = answer?.outcome === 'applied' ? answer.batches : [];
  return createAuthoringEngine({
    catalog,
    contract,
    plans: [],
    adapter: createScriptedAdapter(
      parseScript({
        script: 1,
        steps: [
          {
            when: { includes: ['equipment'], place: SLOT },
            tools: [
              ...batches.map((batch) => ({
                name: 'plan_apply',
                input: { ops: Object(batch)['ops'], reason: 'scripted' },
              })),
              { name: 'finish', input: { summary: 'Added it to this job page.', notes: [] } },
            ],
          },
        ],
      }),
    ),
  });
}

const blank: AuthoringConversation = {
  id: '00000000-0000-4000-8000-0000000000c1',
  tenant: 'tenant-a',
  feature,
  version: 0,
  state: 'open',
  start: 'blank',
  name: 'Job equipment',
  owner: 'tenant',
  fixtures: null,
  base: BLANK_BASE,
  installed: null,
  pins: { catalog: digestJson(catalog), contract: digestJson(contract) },
  authorTurns: 0,
  maxAuthorTurns: 20,
  turns: [],
  draft: null,
  candidates: [],
};

const MESSAGE = 'Add the equipment we brought to this job';

describe('adding to the page Studio was opened from', () => {
  it('offers the authorable slots as places', () => {
    expect(engine().places).toEqual([SLOT]);
  });

  it('carries the place into the brief, and the draft puts a panel in that slot', async () => {
    const authoring = engine();
    const answer = await authoring.respond({
      conversation: blank,
      message: MESSAGE,
      expectedVersion: 0,
      place: SLOT,
      signal,
    });
    expect(answer.kind).toBe('save');
    if (answer.kind !== 'save') return;
    const shown = authoring.view(applySave(blank, answer.save));
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test projection
    const pages = (shown as { draft: { preview: { pages: { id: string; slot: unknown }[] } } })
      .draft.preview.pages;
    expect(pages.map((page) => [page.id, page.slot])).toEqual([
      ['add-kit', null],
      ['job-kit', SLOT],
    ]);
  });

  it('has no place without one, or for a slot it does not offer', async () => {
    const authoring = engine();
    for (const place of [undefined, 'job.details.main']) {
      // oxlint-disable-next-line no-await-in-loop -- two turns, one after the other
      const answer = await authoring.respond({
        conversation: blank,
        message: MESSAGE,
        expectedVersion: 0,
        ...(place === undefined ? {} : { place }),
        signal,
      });
      // The script answers only in the sidebar: without the place it has nothing to say.
      expect(answer).toMatchObject({ kind: 'save', save: { reply: { kind: 'unsupported' } } });
    }
  });
});
