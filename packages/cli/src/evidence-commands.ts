/**
 * Provider evidence for guards (ADR-0026) and guard rollout reports (ADR-0021).
 *
 * - `suite push <suite.json> --app --feature`: records the provider's behavioural suite for one
 *   hook of a feature (an acceptance fixture document of guard cases). Every later build runs it on
 *   its artifact; approving a guard-bearing artifact needs that evidence to pass. A suite is not
 *   the author's `--acceptance` cases and never comes from the feature's source.
 * - `suite list --app --feature`: the current suite of each hook.
 * - `evidence show <build-id>`: what the suites gave on the build's artifact, and whether it can be
 *   approved (or why not). `release approve` and `publication approve` take `--evidence <digest>`
 *   to name the evidence the publisher reviewed.
 * - `guard-rollout report --app --env --tenant --hook --state --generation [--guard f=sha256:…]
 *   [--message]`: tells the control plane where the app's coordinated guard rollout stands, so
 *   Studio shows a guard-bearing revision as active only once the app enforces it.
 */

import { readFileSync } from 'node:fs';

import { check } from './commands.ts';
import type { CommandContext } from './commands.ts';
import { ApiError, CliError, UsageError, printable } from './errors.ts';
import { API_OPTIONS, APP_ENV, listFlag, requiredFlag, stringFlag } from './flags.ts';
import type { CommandSpec, Values } from './flags.ts';

/** The control plane's limit on a suite's canonical JSON. */
const MAX_SUITE_BYTES = 64 * 1024;
const HOOK = /^[a-z][a-z0-9]*(\.[a-z][A-Za-z0-9]*){1,7}$/u;
const STATES = ['staging', 'open', 'blocked', 'suspended'] as const;

export type EvidenceCommand =
  | 'suite push'
  | 'suite list'
  | 'evidence show'
  | 'guard-rollout report';

export const EVIDENCE_COMMANDS: Readonly<Record<EvidenceCommand, CommandSpec>> = {
  'suite push': {
    positionals: ['file'],
    options: { ...API_OPTIONS, app: { type: 'string' }, feature: { type: 'string' } },
    api: true,
  },
  'suite list': {
    positionals: [],
    options: { ...API_OPTIONS, app: { type: 'string' }, feature: { type: 'string' } },
    api: true,
  },
  'evidence show': { positionals: ['build-id'], options: { ...API_OPTIONS }, api: true },
  'guard-rollout report': {
    positionals: [],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      tenant: { type: 'string' },
      hook: { type: 'string' },
      state: { type: 'string' },
      generation: { type: 'string' },
      guard: { type: 'string', multiple: true },
      message: { type: 'string' },
    },
    api: true,
  },
};

export function isEvidenceCommand(name: string): name is EvidenceCommand {
  return Object.hasOwn(EVIDENCE_COMMANDS, name);
}

/** `--evidence` values of an approval: evidence digests, at most one per guarded hook. */
export function evidenceFlag(values: Values): readonly string[] {
  const digests = listFlag(values, 'evidence').map((digest) => check.digest(digest, '--evidence'));
  if (digests.length > 4) throw new UsageError('--evidence names at most 4 evidence digests');
  if (new Set(digests).size !== digests.length) throw new UsageError('--evidence repeats a digest');
  return digests;
}

const segment = (value: string): string => encodeURIComponent(value);
const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

function member(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

function text(value: unknown, ...path: string[]): string {
  const found = member(value, ...path);
  return typeof found === 'string' || typeof found === 'number'
    ? printable(String(found), 300)
    : '-';
}

function readSuite(path: string): unknown {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new CliError(`cannot read the suite ${path}`);
  }
  // Formatting may make the file larger than its canonical form; the control plane checks that.
  if (bytes.length > 4 * MAX_SUITE_BYTES) {
    throw new CliError(`the suite ${path} is larger than ${4 * MAX_SUITE_BYTES} bytes`);
  }
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new CliError(`the suite ${path} is not JSON`);
  }
}

/** `--guard <feature>=sha256:<hex>`. */
function guardRef(value: string): { feature: string; artifact: string } {
  const at = value.indexOf('=');
  if (at < 1)
    throw new UsageError(`--guard ${printable(value, 80)}: expected <feature>=sha256:<64 hex>`);
  return {
    feature: check.feature(value.slice(0, at)),
    artifact: check.digest(value.slice(at + 1), '--guard artifact'),
  };
}

/** A 409 refusal with its code, so scripts can tell why. */
function refusal(error: unknown): never {
  if (error instanceof ApiError && error.status === 409) {
    throw new CliError(`refused: ${error.serverMessage ?? 'the request was refused'}`, {
      traceId: error.traceId,
    });
  }
  throw error;
}

export async function evidenceDispatch(
  context: CommandContext,
  name: EvidenceCommand,
  positionals: readonly string[],
  values: Values,
): Promise<void> {
  const [first = ''] = positionals;
  const emit = (value: unknown): void => context.stdout(JSON.stringify(value, null, 2));
  switch (name) {
    case 'suite push':
    case 'suite list': {
      const app = check.app(requiredFlag(values, 'app'));
      const feature = check.feature(requiredFlag(values, 'feature'));
      const path = `/apps/${segment(app)}/features/${segment(feature)}/suites`;
      if (name === 'suite list') {
        const response = await context.client.request('GET', path, { expect: [200] });
        if (context.json) return emit(response.body);
        const suites = member(response.body, 'suites');
        if (!Array.isArray(suites) || suites.length === 0) {
          context.stdout(`no provider suites for ${app}/${feature}`);
          return;
        }
        for (const suite of suites) {
          context.stdout(
            `${text(suite, 'hook')} revision ${text(suite, 'revision')} ${text(suite, 'digest')} (${text(suite, 'cases')} cases)`,
          );
        }
        return;
      }
      const response = await context.client.request('POST', path, {
        body: encode(readSuite(first)),
        expect: [200, 201],
      });
      if (context.json) return emit(response.body);
      context.stdout(
        `${response.status === 201 ? 'recorded' : 'unchanged:'} ${feature} ${text(response.body, 'hook')} suite revision ${text(response.body, 'revision')} (${text(response.body, 'cases')} cases)`,
      );
      context.stdout(`  digest ${text(response.body, 'digest')}`);
      context.stdout('  builds from now on run it; approval needs it to pass on the artifact');
      return;
    }
    case 'evidence show': {
      const buildId = check.uuid(first, 'build id');
      const response = await context.client.request('GET', `/builds/${segment(buildId)}/evidence`, {
        expect: [200],
      });
      if (context.json) return emit(response.body);
      context.stdout(`build ${buildId} artifact ${text(response.body, 'artifactDigest')}`);
      const evidence = member(response.body, 'evidence');
      for (const row of Array.isArray(evidence) ? evidence : []) {
        context.stdout(
          `  ${text(row, 'hook')} suite revision ${text(row, 'suite', 'revision')}: ${text(row, 'outcome')} (${text(row, 'passed')} of ${text(row, 'total')}) evidence ${text(row, 'digest')}`,
        );
      }
      const approval = member(response.body, 'approval');
      if (approval === null || approval === undefined) {
        context.stdout('  no guards: approval needs no provider evidence');
      } else {
        const reason = member(approval, 'reason');
        context.stdout(
          `  approval: ${text(approval, 'state')}${typeof reason === 'string' ? ` — ${printable(reason, 600)}` : ''}`,
        );
      }
      return;
    }
    case 'guard-rollout report': {
      const app = check.app(requiredFlag(values, 'app'));
      const environment = check.environment(requiredFlag(values, 'env'));
      const hook = requiredFlag(values, 'hook');
      if (!HOOK.test(hook)) throw new UsageError('--hook must be a hook name (job.beforeComplete)');
      const state = requiredFlag(values, 'state');
      if (!(STATES as readonly string[]).includes(state)) {
        throw new UsageError(`--state must be one of ${STATES.join(', ')}`);
      }
      const generationText = requiredFlag(values, 'generation');
      if (!/^\d{1,15}$/u.test(generationText)) {
        throw new UsageError('--generation must be a non-negative integer');
      }
      const message = stringFlag(values, 'message');
      const body = {
        tenant: check.tenant(requiredFlag(values, 'tenant')),
        hook,
        state,
        generation: Number(generationText),
        guards: listFlag(values, 'guard').map(guardRef),
        ...(message === undefined ? {} : { message }),
      };
      const response = await context.client
        .request(
          'POST',
          `/apps/${segment(app)}/environments/${segment(environment)}/guard-rollouts`,
          { body: encode(body), expect: [201] },
        )
        .catch(refusal);
      if (context.json) return emit(response.body);
      context.stdout(
        `reported ${body.tenant} ${hook}: ${state} at generation ${body.generation} to ${app}/${environment}`,
      );
      return;
    }
    default:
      throw new UsageError('unknown command');
  }
}
