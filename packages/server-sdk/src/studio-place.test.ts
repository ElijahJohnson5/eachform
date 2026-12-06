// "Add something here" through the Studio relay: a turn may name the slot the admin is adding to
// (`place: { slot }`), only one of the engine's places, and the engine gets it.
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TrustedContext } from './context.ts';
import type { StudioAuthoring } from './studio-authoring.ts';
import { createStudioHandlers } from './studio.ts';

const origin = 'https://fieldops.test';
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const id = '01980000-0000-7000-8000-0000000000bc';
const feature = 'studio-tenant-01980000000070008000000000000abd';
const author: TrustedContext = { tenantId: 'tenant-a', actor: { id: 'admin-a', roles: ['admin'] } };
const SLOT = 'job.details.sidebar';

const blank = {
  id,
  tenant: 'tenant-a',
  feature,
  version: 0,
  state: 'open',
  start: 'blank',
  name: 'Job equipment',
  owner: 'tenant',
  fixtures: { fixtures: 1, feature, pageContext: {}, resources: {}, records: {}, samples: [] },
  base: null,
  installed: null,
  pins: { catalog: digest('c'), contract: digest('d') },
  authorTurns: 0,
  maxAuthorTurns: 20,
  turns: [],
  draft: null,
};

function browser(body: unknown): Request {
  return new Request(`${origin}/api/eachform/studio`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-eachform-request': '1' },
    body: JSON.stringify(body),
  });
}

function engine(): StudioAuthoring & { places: readonly string[]; asked: (string | undefined)[] } {
  const asked: (string | undefined)[] = [];
  return {
    asked,
    places: [SLOT],
    pins: { catalog: digest('c'), contract: digest('d') },
    view: (conversation) => ({ id: conversation.id }),
    respond: ({ message, expectedVersion, place }) => {
      asked.push(place);
      return Promise.resolve({
        kind: 'save',
        save: {
          expectedVersion,
          baseArtifactDigest: null,
          state: 'clarifying',
          message: { text: message },
          reply: { kind: 'clarification', body: { question: 'Who uses it?' } },
          draft: null,
        },
      });
    },
    prepareCandidate: () => ({
      kind: 'refuse',
      refusal: { code: 'no_draft', message: 'Nothing to build yet.' },
    }),
  };
}

function relay(authoring: StudioAuthoring) {
  return createStudioHandlers({
    allowedOrigin: origin,
    controlPlane: { url: 'http://127.0.0.1:8000', brokerToken: 'efm_sb_private' },
    resolveAuthor: async () => author,
    authoring,
  });
}

function transport(...responses: Response[]) {
  const stub = vi.fn<typeof fetch>();
  stub.mockResolvedValueOnce(Response.json({ token: 'efm_ss_private' }));
  for (const response of responses) stub.mockResolvedValueOnce(response);
  vi.stubGlobal('fetch', stub);
  return stub;
}

const turn = (extra: Record<string, unknown>) =>
  browser({ message: 'Add the equipment we brought', expectedVersion: 0, ...extra });
const TURNS = ['authoring', 'conversations', id, 'turns'];

afterEach(() => vi.unstubAllGlobals());

describe('a turn that adds to the page Studio was opened from', () => {
  it('hands the engine the place', async () => {
    const authoring = engine();
    transport(
      Response.json(blank),
      Response.json({ token: 'efm_ss_second' }),
      Response.json({ ...blank, version: 1, state: 'clarifying' }, { status: 201 }),
    );
    const response = await relay(authoring).handle(turn({ place: { slot: SLOT } }), TURNS);
    expect(response.status).toBe(201);
    expect(authoring.asked).toEqual([SLOT]);
  });

  it('refuses a place the engine does not offer, or anything but { slot }', async () => {
    for (const place of [
      { slot: 'job.details.main' },
      { slot: SLOT, tenant: 'tenant-b' },
      { slot: 7 },
      { slot: 'Job Details' },
      SLOT,
      null,
    ]) {
      const authoring = engine();
      transport(Response.json(blank));
      // oxlint-disable-next-line no-await-in-loop -- each case stubs the control plane in turn
      const response = await relay(authoring).handle(turn({ place }), TURNS);
      expect(response.status).toBe(400);
      expect(authoring.asked).toEqual([]);
    }
  });

  it('has no place when the turn names none', async () => {
    const authoring = engine();
    transport(
      Response.json(blank),
      Response.json({ token: 'efm_ss_second' }),
      Response.json({ ...blank, version: 1, state: 'clarifying' }, { status: 201 }),
    );
    expect((await relay(authoring).handle(turn({}), TURNS)).status).toBe(201);
    expect(authoring.asked).toEqual([undefined]);
  });
});
