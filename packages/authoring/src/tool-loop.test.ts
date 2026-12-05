// The bounded tool loop (experience plan §8.3, ADR-0029): each tool, repairs inside the turn, the
// limit of 12 calls, and endings that keep or discard the turn's batches. Driven by scripted tool
// steps (the CI adapter) on the reference app's catalog and plans.
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import type { AuthoringAdapter, ToolTurnRequest } from './adapter.ts';
import { normalizePlan } from './ops/normalize.ts';
import { createScriptedAdapter, parseScript } from './scripted-adapter.ts';
import type { ScriptCall } from './scripted-adapter.ts';
import { catalog as catalogValue, contract, plans } from './test-fixtures.ts';
import { catalogTools } from './tool-catalog.ts';
import { MAX_TOOL_CALLS, runToolLoop } from './tool-loop.ts';
import type { AppliedBatch } from './tool-loop.ts';
import { buildToolBrief, TOOL_SYSTEM_PROMPT } from './tool-prompt.ts';
import type { Evaluation } from './turn.ts';

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference app's checked fixtures
const catalog = catalogValue as CapabilityCatalog;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reference app's checked fixtures
const equipment = normalizePlan(plans[0] as FeaturePlan);
const pins = { catalog: `sha256:${'1'.repeat(64)}`, contract: `sha256:${'2'.repeat(64)}` };
const signal = new AbortController().signal;

const evaluate = (plan: FeaturePlan): Evaluation => ({
  ok: true,
  draft: {
    plan: { ...plan },
    planDigest: `sha256:${'3'.repeat(64)}`,
    manifestDigest: `sha256:${'4'.repeat(64)}`,
    warnings: [],
  },
});

const rename: ScriptCall = {
  name: 'plan_apply',
  input: {
    ops: [{ op: 'setPageTitle', page: 'equipment-attention', title: 'Needs attention' }],
    reason: 'rename the page',
  },
};
const finish: ScriptCall = { name: 'finish', input: { summary: 'Renamed the page.', notes: [] } };

function scripted(...tools: (ScriptCall | ScriptCall[])[]): AuthoringAdapter {
  return createScriptedAdapter(
    parseScript({ script: 1, steps: [{ when: { includes: [] }, tools }] }),
  );
}

async function run(adapter: AuthoringAdapter, extra: { maxCalls?: number } = {}) {
  const applied: AppliedBatch[] = [];
  const statuses: string[] = [];
  const outcome = await runToolLoop({
    adapter,
    system: TOOL_SYSTEM_PROMPT,
    brief: buildToolBrief({
      catalog,
      pins,
      draft: { kind: 'installed revision', plan: equipment },
      published: equipment,
      fixtures: undefined,
    }),
    conversation: [],
    message: 'Rename the attention page',
    context: {
      catalog,
      contract,
      tools: catalogTools(catalog),
      declaredRoles: new Set(Object.keys(catalog.roles ?? {})),
    },
    start: equipment,
    published: equipment,
    evaluate,
    signal,
    ...extra,
    onApplied: (batch) => applied.push(batch),
    onStatus: (text) => statuses.push(text),
  });
  return { outcome, applied, statuses };
}

/** An adapter that records each request and answers with `answer(request)`. */
function recording(
  answer: (request: ToolTurnRequest) => ReturnType<NonNullable<AuthoringAdapter['step']>>,
) {
  const requests: ToolTurnRequest[] = [];
  const adapter: AuthoringAdapter = {
    name: 'test',
    propose: () => Promise.reject(new Error('single-shot not used')),
    step: (request, abort) => {
      requests.push(structuredClone(request));
      return abort.aborted ? Promise.reject(new Error('aborted')) : answer(request);
    },
  };
  return { adapter, requests };
}

describe('the tool loop', () => {
  it('applies a batch, reports it as provisional and finishes with a draft', async () => {
    const { outcome, applied, statuses } = await run(scripted(rename, finish));
    expect(applied).toHaveLength(1);
    expect(applied[0]?.lines).toHaveLength(1);
    expect(applied[0]?.lines[0]).toMatch(/“Needs attention”/);
    expect(applied[0]?.plan.pages['equipment-attention']?.title).toBe('Needs attention');
    expect(statuses).toContain('Changing the draft…');
    expect(outcome).toMatchObject({
      kind: 'draft',
      summary: 'Renamed the page.',
      toolCalls: 2,
      changes: applied[0]?.lines,
      batches: [{ opsVersion: 1, ops: [{ op: 'setPageTitle' }] }],
    });
  });

  it('reports a refused batch to the model, which repairs it inside the turn', async () => {
    const broken: ScriptCall = {
      name: 'plan_apply',
      input: { ops: [{ op: 'setPageTitle', page: 'no-such-page', title: 'X' }], reason: 'try' },
    };
    const { adapter, requests } = recording((request) => {
      const step = request.exchanges.length;
      const call = [broken, rename, finish][step] ?? finish;
      return Promise.resolve({ text: '', calls: [{ id: `c${step}`, ...call }] });
    });
    const { outcome, applied } = await run(adapter);
    const first = requests[1]?.exchanges[0]?.results[0];
    expect(first?.isError).toBe(true);
    expect(first?.content).toMatch(/^Not applied: nothing changed\. Problems:/);
    expect(first?.content).toContain('no-such-page');
    expect(applied).toHaveLength(1);
    expect(outcome).toMatchObject({ kind: 'draft', toolCalls: 3 });
  });

  it('answers each read tool from the catalog and the provisional draft', async () => {
    const { adapter, requests } = recording((request) => {
      const step = request.exchanges.length;
      const calls: ScriptCall[][] = [
        [
          { name: 'catalog_search', input: { query: 'equipment' } },
          { name: 'catalog_describe', input: { id: 'storage' } },
          { name: 'plan_read', input: { path: '/pages/equipment-attention/title' } },
          { name: 'plan_read', input: { path: '/no/such' } },
          { name: 'no_such_tool', input: {} },
        ],
        [finish],
      ];
      return Promise.resolve({
        text: '',
        calls: (calls[step] ?? [finish]).map((call, index) =>
          Object.assign({ id: `c${step}-${index}` }, call),
        ),
      });
    });
    const { outcome } = await run(adapter);
    const results = requests[1]?.exchanges[0]?.results ?? [];
    expect(results.map((result) => result.isError)).toEqual([false, false, false, true, true]);
    expect(results[2]?.content).toBe(JSON.stringify(equipment.pages['equipment-attention']?.title));
    expect(results[4]?.content).toMatch(/There is no tool/);
    // `finish` with nothing applied is refused; the model then runs out of calls.
    expect(outcome.kind).toBe('invalid');
  });

  it('stops after 12 tool calls without saving anything', async () => {
    const { adapter } = recording(() =>
      Promise.resolve({ text: '', calls: [{ id: 'x', name: 'plan_read', input: {} }] }),
    );
    const { outcome } = await run(adapter);
    expect(MAX_TOOL_CALLS).toBe(12);
    expect(outcome).toMatchObject({ kind: 'invalid', reason: 'limit', attempts: 12 });
    expect(outcome.kind === 'invalid' && outcome.explanation).toMatch(
      /more than the 12 steps a request may take\. Nothing was changed/,
    );
  });

  it('says what was wrong when the turn runs out of calls on a batch the checks refuse', async () => {
    const refused: ScriptCall = {
      name: 'plan_apply',
      input: {
        ops: [{ op: 'setAudience', page: 'equipment-attention', roles: ['shop_lead'] }],
        reason: 'shop leads only',
      },
    };
    const { adapter } = recording(() =>
      Promise.resolve({ text: '', calls: [Object.assign({ id: 'r' }, refused)] }),
    );
    const { outcome, applied } = await run(adapter);
    expect(applied).toEqual([]);
    expect(outcome).toMatchObject({ kind: 'invalid', reason: 'limit', attempts: 12 });
    if (outcome.kind !== 'invalid') throw new Error('expected an invalid turn');
    expect(outcome.explanation).toMatch(/kept failing the checks.*What was wrong is listed below/);
    expect(outcome.diagnostics).toEqual([
      expect.objectContaining({ severity: 'error', message: expect.stringContaining('shop_lead') }),
    ]);
  });

  it('counts a step without a tool call, and nudges the model to use one', async () => {
    const { adapter, requests } = recording((request) =>
      Promise.resolve(
        request.exchanges.length === 0
          ? { text: 'Sure, I will rename it.', calls: [] }
          : {
              text: '',
              calls: [
                {
                  id: 'f',
                  name: 'unsupported',
                  input: { explanation: 'No.', missing: [], alternatives: [] },
                },
              ],
            },
      ),
    );
    const { outcome } = await run(adapter, { maxCalls: 3 });
    expect(requests[1]?.exchanges[0]?.nudge).toMatch(/tool/);
    expect(outcome).toMatchObject({ kind: 'unsupported', explanation: 'No.' });
  });

  it('ends with a question only for declared roles, and discards batches when it asks', async () => {
    const { adapter, requests } = recording((request) => {
      const step = request.exchanges.length;
      const calls: ScriptCall[] = [
        rename,
        {
          name: 'ask',
          input: {
            question: 'Who?',
            about: 'role',
            options: [
              { value: 'shop_lead', label: 'Shop lead' },
              { value: 'admin', label: 'Admins' },
            ],
          },
        },
        {
          name: 'ask',
          input: {
            question: 'Who should see it?',
            about: 'role',
            options: [
              { value: 'supervisor', label: 'Supervisors' },
              { value: 'admin', label: 'Admins' },
            ],
          },
        },
      ];
      return Promise.resolve({ text: '', calls: [{ id: `c${step}`, ...(calls[step] ?? finish) }] });
    });
    const { outcome, applied } = await run(adapter);
    expect(requests[2]?.exchanges[1]?.results[0]?.isError).toBe(true);
    expect(applied).toHaveLength(1);
    expect(outcome).toMatchObject({
      kind: 'clarification',
      question: 'Who should see it?',
      options: [{ value: 'supervisor' }, { value: 'admin' }],
    });
  });

  it('turns an adapter failure into an unavailable answer', async () => {
    const { adapter } = recording(() => Promise.reject(new TypeError('fetch failed')));
    const { outcome } = await run(adapter);
    expect(outcome).toMatchObject({ kind: 'invalid', reason: 'unavailable' });
  });

  it('refuses an operation batch that does not parse, with the reason', async () => {
    const { adapter, requests } = recording((request) => {
      const step = request.exchanges.length;
      const calls: ScriptCall[] = [
        { name: 'plan_apply', input: { ops: [{ op: 'dropDatabase' }], reason: 'x' } },
        { name: 'plan_apply', input: { ops: 'nope' } },
      ];
      return Promise.resolve({ text: '', calls: [{ id: `c${step}`, ...(calls[step] ?? rename) }] });
    });
    await run(adapter, { maxCalls: 3 });
    expect(requests[1]?.exchanges[0]?.results[0]).toMatchObject({ isError: true });
    expect(requests[2]?.exchanges[1]?.results[0]).toMatchObject({ isError: true });
  });
});
