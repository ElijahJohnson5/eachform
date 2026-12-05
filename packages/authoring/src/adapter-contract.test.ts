// One contract for every authoring adapter (ADR-0023): the deterministic adapter, Claude and OpenAI
// (against fake transports) go through the same engine, result parser, plan checker and bounded
// repairs, and an invalid answer or a provider failure keeps the last valid draft.
import type { AuthoringConversation } from '@eachform/server/studio';
import { describe, expect, it } from 'vitest';

import type { AuthoringAdapter } from './adapter.ts';
import { createAnthropicAdapter } from './anthropic-adapter.ts';
import { createAuthoringEngine } from './engine.ts';
import { createOpenAiAdapter } from './openai-adapter.ts';
import { SYSTEM_PROMPT } from './prompt.ts';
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
import { anthropicMessage, fakeOpenAi, openAiBody, stubAnthropic } from './test-providers.ts';

/** One adapter answering with `outputs` in order (strings verbatim, values as JSON), or failing. */
interface Harness {
  readonly name: string;
  readonly answering: (outputs: readonly unknown[]) => AuthoringAdapter;
  readonly failing: () => AuthoringAdapter;
  /** What the adapter sent to its provider (serialized), when it sends anything. */
  readonly sent: () => string[];
}

const text = (output: unknown): string =>
  typeof output === 'string' ? output : JSON.stringify(output);

function scripted(): Harness {
  return {
    name: 'scripted',
    answering: (outputs) =>
      createScriptedAdapter(
        parseScript({
          script: 1,
          steps: outputs.map((raw, attempt) => ({
            when: { includes: [], attempt },
            reply: { raw },
          })),
        }),
      ),
    // A patch that does not apply: the adapter rejects.
    failing: () =>
      createScriptedAdapter(
        parseScript({
          script: 1,
          steps: [
            {
              when: { includes: [] },
              reply: { kind: 'plan', message: 'x', patch: [{ op: 'remove', path: '/no/such' }] },
            },
          ],
        }),
      ),
    sent: () => [],
  };
}

function anthropic(): Harness {
  const sent: unknown[] = [];
  return {
    name: 'anthropic',
    answering(outputs) {
      const { client, calls } = stubAnthropic((call) =>
        anthropicMessage('end_turn', text(outputs[call])),
      );
      sent.length = 0;
      return withRecording(createAnthropicAdapter({ client }), () => sent.push(...calls.splice(0)));
    },
    failing() {
      const error = Object.assign(new Error('500 overloaded'), { name: 'InternalServerError' });
      return createAnthropicAdapter({ client: stubAnthropic(() => error).client });
    },
    sent: () => sent.map((value) => JSON.stringify(value)),
  };
}

function openai(): Harness {
  const sent: unknown[] = [];
  return {
    name: 'openai',
    answering(outputs) {
      const { fetch, bodies } = fakeOpenAi((call) =>
        Response.json(openAiBody(text(outputs[call]))),
      );
      sent.length = 0;
      return withRecording(createOpenAiAdapter({ apiKey: () => 'test-key', fetch }), () =>
        sent.push(...bodies.splice(0)),
      );
    },
    failing: () =>
      createOpenAiAdapter({
        apiKey: () => 'test-key',
        fetch: fakeOpenAi(() => Response.json({ error: { message: 'down' } }, { status: 503 }))
          .fetch,
      }),
    sent: () => sent.map((value) => JSON.stringify(value)),
  };
}

/** Records what an adapter sent after each call. */
function withRecording(adapter: AuthoringAdapter, record: () => void): AuthoringAdapter {
  return {
    ...adapter,
    async propose(request, signal) {
      try {
        return await adapter.propose(request, signal);
      } finally {
        record();
      }
    },
  };
}

const signal = new AbortController().signal;
const clarify = {
  kind: 'clarify',
  message: 'Which role should see the page?',
  about: 'role',
  options: [
    { value: 'supervisor', label: 'Supervisors' },
    { value: 'admin', label: 'Admins' },
  ],
  planJson: '',
  notes: [],
};

/** A conversation with a valid draft, made with the deterministic demo script. */
async function withDraft(): Promise<AuthoringConversation> {
  const engine = createAuthoringEngine({
    catalog,
    contract,
    plans,
    fixtures,
    adapter: createScriptedAdapter(parseScript(demoScript)),
  });
  let conversation = conversationFor('equipment-management', 0);
  for (const message of ['out of service equipment for the shop leads', 'supervisor']) {
    // oxlint-disable-next-line no-await-in-loop -- each turn continues the previous one
    const answer = await engine.respond({
      conversation,
      message,
      expectedVersion: conversation.version,
      signal,
    });
    if (answer.kind !== 'save') throw new Error('refused');
    conversation = applySave(conversation, answer.save);
  }
  return conversation;
}

async function turn(adapter: AuthoringAdapter, conversation: AuthoringConversation) {
  // The single-shot contract (ADR-0023); the tool loop has its own (`tool-loop.test.ts`).
  const engine = createAuthoringEngine({
    catalog,
    contract,
    plans,
    fixtures,
    adapter,
    mode: 'single-shot',
  });
  const answer = await engine.respond({
    conversation,
    message: 'Also show the notes first.',
    expectedVersion: conversation.version,
    signal,
  });
  if (answer.kind !== 'save') throw new Error('refused');
  return answer.save;
}

describe.each([scripted(), anthropic(), openai()])('the $name adapter', (harness) => {
  it('turns a valid clarifying question into a clarification', async () => {
    const save = await turn(
      harness.answering([clarify]),
      conversationFor('equipment-management', 0),
    );
    expect(save.reply).toMatchObject({ kind: 'clarification', body: { about: 'role' } });
    expect(save.state).toBe('clarifying');
  });

  it('repairs malformed output a bounded number of times, then keeps the last valid draft', async () => {
    const conversation = await withDraft();
    const save = await turn(
      harness.answering(['not json', { ...clarify, extra: 1 }, { ...clarify, kind: 'publish' }]),
      conversation,
    );
    expect(save.reply).toMatchObject({ kind: 'invalid', body: { reason: 'output', attempts: 3 } });
    expect(save.draft).toBeNull();
    expect(save.state).toBe('previewing');
  });

  it('feeds checker diagnostics back and accepts a repaired plan', async () => {
    const conversation = await withDraft();
    const plan: Record<string, unknown> = structuredClone(conversation.draft?.plan ?? {});
    const page = Reflect.get(Object(plan['pages']), 'equipment-out-of-service');
    page.audience = { roles: ['shop_lead'] };
    const bad = {
      ...clarify,
      kind: 'plan',
      about: 'none',
      options: [],
      planJson: JSON.stringify(plan),
    };
    page.audience = { roles: ['supervisor', 'admin'] };
    const good = { ...bad, message: 'Supervisors and admins.', planJson: JSON.stringify(plan) };
    const save = await turn(harness.answering([bad, good]), conversation);
    expect(save.reply).toMatchObject({ kind: 'draft', body: { attempts: 2 } });
    expect(save.draft?.planDigest).toMatch(/^sha256:/);
    // What a provider adapter sent on the repair (the scripted adapter sends nothing).
    const repair =
      harness.sent()[1] ?? (harness.name === 'scripted' ? 'plan.audience.unknown_role' : '');
    expect(repair).toContain('plan.audience.unknown_role');
  });

  it('fails closed when the adapter or provider fails, keeping the last valid draft', async () => {
    const conversation = await withDraft();
    const save = await turn(harness.failing(), conversation);
    expect(save.reply).toMatchObject({ kind: 'invalid', body: { reason: 'unavailable' } });
    expect(save.draft).toBeNull();
    expect(save.state).toBe('previewing');
  });

  it('sends the same generic prompt and only the scoped brief', async () => {
    await turn(harness.answering([clarify]), conversationFor('equipment-management', 0));
    for (const request of harness.sent()) {
      expect(request).toContain(JSON.stringify(SYSTEM_PROMPT).slice(1, 200));
      expect(request).toContain('Synthetic sample data');
      expect(request).not.toMatch(/tenant-a|efm_s[bs]_|ANTHROPIC_API_KEY|OPENAI_API_KEY/);
    }
  });
});
