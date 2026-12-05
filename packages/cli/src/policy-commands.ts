/**
 * The environment's publish policy (ADR-0027): which tenant changes go live with no provider
 * action, which wait for a review, and which are refused. `show` prints the current revision,
 * `set` stores a `publish-policy` document as a new one, `preset` stores a built-in preset, and
 * `simulate` replays a draft over the change facts of the latest decisions, storing nothing.
 */

import { DOCUMENTS, ProtocolError, canonicalBytes, parseDocument } from '@eachform/protocol';

import { check, readLocal } from './commands.ts';
import type { CommandContext } from './commands.ts';
import { CliError, UsageError, printable } from './errors.ts';
import { API_OPTIONS, APP_ENV, requiredFlag } from './flags.ts';
import type { CommandSpec, Values } from './flags.ts';

export type PolicyCommand = 'policy show' | 'policy set' | 'policy preset' | 'policy simulate';

export const POLICY_COMMANDS: Readonly<Record<PolicyCommand, CommandSpec>> = {
  'policy show': { positionals: [], options: { ...API_OPTIONS, ...APP_ENV }, api: true },
  'policy set': { positionals: ['file'], options: { ...API_OPTIONS, ...APP_ENV }, api: true },
  'policy preset': { positionals: ['name'], options: { ...API_OPTIONS, ...APP_ENV }, api: true },
  'policy simulate': { positionals: ['file'], options: { ...API_OPTIONS, ...APP_ENV }, api: true },
};

const PRESETS = ['review-everything', 'recommended', 'open'] as const;

export function isPolicyCommand(name: string): name is PolicyCommand {
  return Object.hasOwn(POLICY_COMMANDS, name);
}

const segment = (value: string): string => encodeURIComponent(value);

function member(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

function text(value: unknown, key: string): string {
  const found = member(value, key);
  if (typeof found === 'string') return printable(found, 200);
  if (typeof found === 'number' || typeof found === 'boolean') return String(found);
  return '-';
}

/** Reads and checks a local publish-policy document; returns its canonical bytes. */
function readPolicy(path: string): Uint8Array {
  const bytes = readLocal(path, DOCUMENTS['publish-policy'].maxBytes, 'the publish policy');
  try {
    return canonicalBytes(parseDocument('publish-policy', bytes));
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
    throw new CliError(`${path} is not a valid publish policy (${error.stage}): ${error.message}`);
  }
}

/** Prints a policy document's rules, default, limits and floors. */
function describe(context: CommandContext, policy: unknown): void {
  context.stdout(`  preset ${text(policy, 'preset')}, default ${text(policy, 'default')}`);
  const tenants = member(member(policy, 'tenants'), 'autoPublish');
  context.stdout(`  automatic publishing for: ${JSON.stringify(tenants ?? 'all')}`);
  const rules = member(policy, 'rules');
  if (Array.isArray(rules) && rules.length > 0) {
    context.stdout('  RULE  THEN  WHEN');
    for (const rule of rules) {
      context.stdout(
        `  ${text(rule, 'id')}  ${text(rule, 'then')}  ${printable(JSON.stringify(member(rule, 'when')), 200)}`,
      );
    }
  } else {
    context.stdout('  no rules: every change gets the default');
  }
  const limits = member(policy, 'limits');
  context.stdout(
    `  limits: ${text(limits, 'pagesPerTenant')} pages, ${text(limits, 'collectionsPerTenant')} collections per tenant; ${text(limits, 'autoPublishesPerHour')} automatic publications an hour`,
  );
  context.stdout(`  floors: ${printable(JSON.stringify(member(policy, 'floors')), 300)}`);
}

export async function policyDispatch(
  context: CommandContext,
  name: PolicyCommand,
  positionals: readonly string[],
  values: Values,
): Promise<void> {
  const app = check.app(requiredFlag(values, 'app'));
  const environment = check.environment(requiredFlag(values, 'env'));
  const base = `/apps/${segment(app)}/environments/${segment(environment)}/publish-policy`;
  const emit = (value: unknown): void => context.stdout(JSON.stringify(value, null, 2));

  switch (name) {
    case 'policy show': {
      const response = await context.client.request('GET', base, { expect: [200] });
      if (context.json) return emit(response.body);
      const revision = member(response.body, 'revision');
      context.stdout(
        `publish policy of ${app}/${environment}: ${typeof revision === 'number' ? `revision ${revision}` : 'built-in default (no revision stored)'}`,
      );
      context.stdout(`  digest ${text(response.body, 'digest')}`);
      context.stdout(`  automatic decisions act as ${text(response.body, 'systemActor')}`);
      describe(context, member(response.body, 'policy'));
      return;
    }
    case 'policy set':
    case 'policy preset': {
      const [argument = ''] = positionals;
      let body: Uint8Array;
      if (name === 'policy set') {
        body = readPolicy(argument);
      } else {
        if (!PRESETS.some((known) => known === argument)) {
          throw new UsageError(`the preset must be one of ${PRESETS.join(', ')}`);
        }
        const presets = await context.client.request('GET', `${base}/presets`, { expect: [200] });
        body = canonicalBytes(member(presets.body, argument));
      }
      const response = await context.client.request('PUT', base, { body, expect: [200, 201] });
      if (context.json) return emit(response.body);
      context.stdout(
        response.status === 201
          ? `set the publish policy of ${app}/${environment}: revision ${text(response.body, 'revision')} (${text(response.body, 'preset')})`
          : `unchanged: revision ${text(response.body, 'revision')} is already this policy`,
      );
      context.stdout(`  digest ${text(response.body, 'digest')}`);
      return;
    }
    case 'policy simulate': {
      const [file = ''] = positionals;
      const response = await context.client.request('POST', `${base}/simulate`, {
        body: readPolicy(file),
        expect: [200],
      });
      if (context.json) return emit(response.body);
      const body = response.body;
      context.stdout(
        `Under this draft policy, the last ${text(body, 'considered')} requests would have been: ${text(body, 'permit')} permitted, ${text(body, 'review')} review, ${text(body, 'deny')} denied.`,
      );
      context.stdout(`  ${text(body, 'changed')} would change from what was decided`);
      const without = member(body, 'withoutFacts');
      if (typeof without === 'number' && without > 0) {
        context.stdout(`  ${without} had no change facts and stay in review`);
      }
      const decisions = member(body, 'decisions');
      if (Array.isArray(decisions)) {
        for (const decision of decisions) {
          const recorded = text(decision, 'recorded');
          const simulated = text(decision, 'simulated');
          if (recorded === simulated) continue;
          context.stdout(
            `  ${text(decision, 'tenant')} ${text(decision, 'feature')}: ${recorded} -> ${simulated}`,
          );
        }
      }
      return;
    }
    default:
      throw new UsageError('unknown command');
  }
}
