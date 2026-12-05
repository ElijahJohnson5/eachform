/**
 * The provider's review queue (ADR-0027): tenant requests the publish policy sent to review,
 * decided by request id. `approve` and `refuse` first show what the request binds (tenant,
 * revision, artifact and binding digests, the policy's reasons) and ask for confirmation
 * (`--yes` skips it; a non-interactive run needs it). An approval pins the digests it showed, so
 * the control plane refuses it when the request changed since; `--digest`/`--binding` pin
 * digests the publisher reviewed elsewhere.
 */

import { check } from './commands.ts';
import type { CommandContext } from './commands.ts';
import { ApiError, CliError, UsageError, printable } from './errors.ts';
import { evidenceFlag } from './evidence-commands.ts';
import { API_OPTIONS, APP_ENV, requiredFlag, stringFlag } from './flags.ts';
import type { CommandSpec, Values } from './flags.ts';

export type ReviewCommand = 'reviews' | 'reviews list' | 'reviews approve' | 'reviews refuse';

const LIST: CommandSpec = { positionals: [], options: { ...API_OPTIONS, ...APP_ENV }, api: true };

export const REVIEW_COMMANDS: Readonly<Record<ReviewCommand, CommandSpec>> = {
  reviews: LIST,
  'reviews list': LIST,
  'reviews approve': {
    positionals: ['request-id'],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      yes: { type: 'boolean' },
      digest: { type: 'string' },
      binding: { type: 'string' },
      evidence: { type: 'string', multiple: true },
    },
    api: true,
  },
  'reviews refuse': {
    positionals: ['request-id'],
    options: { ...API_OPTIONS, ...APP_ENV, yes: { type: 'boolean' }, reason: { type: 'string' } },
    api: true,
  },
};

export function isReviewCommand(name: string): name is ReviewCommand {
  return Object.hasOwn(REVIEW_COMMANDS, name);
}

const segment = (value: string): string => encodeURIComponent(value);

function member(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

function text(value: unknown, key: string): string {
  const found = member(value, key);
  return typeof found === 'string' ? printable(found, 200) : '-';
}

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

/** A 409 refusal with its code, so scripts can tell stale approvals from other conflicts. */
export function reviewRefusal(error: unknown): never {
  if (error instanceof ApiError && error.status === 409) {
    const code = error.serverCode === undefined ? '' : ` (${error.serverCode})`;
    throw new CliError(`refused: ${error.serverMessage ?? 'the request changed'}${code}`, {
      traceId: error.traceId,
    });
  }
  throw error;
}

/** The policy's plain-language reasons on a request, one per line. */
function reasons(review: unknown): string[] {
  const listed = member(member(review, 'decision'), 'reasons');
  if (!Array.isArray(listed)) return [];
  return listed.map((reason) => text(reason, 'message'));
}

/** What a decision binds, as the confirmation shows it. */
function summary(context: CommandContext, review: unknown): void {
  context.stdout(
    `request ${text(review, 'id')} (${text(review, 'kind')}, ${text(review, 'state')}) from tenant ${text(review, 'tenant')}`,
  );
  context.stdout(
    `  ${text(review, 'feature')} ${text(review, 'version')} (${text(review, 'origin')})`,
  );
  context.stdout(`  artifact ${text(review, 'artifactDigest')}`);
  context.stdout(`  binding  ${text(review, 'bindingDigest')}`);
  const grants = member(member(review, 'binding'), 'grants');
  context.stdout(`  grants   ${printable(JSON.stringify(grants ?? {}), 300)}`);
  for (const reason of reasons(review)) context.stdout(`  why review: ${reason}`);
  const evidence = member(review, 'evidence');
  if (evidence !== null && evidence !== undefined) {
    context.stdout(`  guard evidence: ${printable(JSON.stringify(evidence), 300)}`);
  }
}

/** Asks before deciding, unless `--yes`. */
async function confirmed(context: CommandContext, values: Values, question: string): Promise<void> {
  if (values['yes'] === true) return;
  if (context.confirm === undefined) {
    throw new UsageError('not a terminal: pass --yes to decide without confirmation');
  }
  if (!(await context.confirm(question))) throw new CliError('nothing was decided');
}

export async function reviewDispatch(
  context: CommandContext,
  name: ReviewCommand,
  positionals: readonly string[],
  values: Values,
): Promise<void> {
  const app = check.app(requiredFlag(values, 'app'));
  const environment = check.environment(requiredFlag(values, 'env'));
  const base = `/apps/${segment(app)}/environments/${segment(environment)}/reviews`;
  const [first = ''] = positionals;
  const emit = (value: unknown): void => context.stdout(JSON.stringify(value, null, 2));

  if (name === 'reviews' || name === 'reviews list') {
    const response = await context.client.request('GET', base, { expect: [200] });
    if (context.json) return emit(response.body);
    const items = member(response.body, 'reviews');
    if (!Array.isArray(items) || items.length === 0) {
      context.stdout(`nothing waits for review in ${app}/${environment}`);
      return;
    }
    context.stdout('REQUEST  KIND  TENANT  FEATURE  VERSION  ORIGIN  WHY');
    for (const item of items) {
      const why = reasons(item)[0] ?? '-';
      context.stdout(
        [
          ...['id', 'kind', 'tenant', 'feature', 'version', 'origin'].map((key) => text(item, key)),
          why,
        ].join('  '),
      );
    }
    return;
  }

  const id = check.uuid(first, 'request id');
  const shown = await context.client.request('GET', `${base}/${id}`, { expect: [200] });
  const review = shown.body;
  if (name === 'reviews approve') {
    const digest = stringFlag(values, 'digest');
    const binding = stringFlag(values, 'binding');
    const evidence = evidenceFlag(values);
    const body = {
      artifactDigest: check.digest(digest ?? text(review, 'artifactDigest'), '--digest'),
      bindingDigest: check.digest(binding ?? text(review, 'bindingDigest'), '--binding'),
      ...(evidence.length > 0 ? { evidence } : {}),
    };
    if (!context.json) summary(context, review);
    await confirmed(
      context,
      values,
      `Approve this ${text(review, 'kind')} for ${text(review, 'tenant')}?`,
    );
    const response = await context.client
      .request('POST', `${base}/${id}/approve`, { body: encode(body), expect: [200] })
      .catch(reviewRefusal);
    if (context.json) return emit(response.body);
    context.stdout(
      `approved ${text(response.body, 'feature')} ${text(response.body, 'version')} for ${text(response.body, 'tenant')}: installed (a new generation)`,
    );
    return;
  }

  const reason = requiredFlag(values, 'reason').trim();
  if (reason.length === 0 || reason.length > 1000) {
    throw new UsageError('--reason must be 1 to 1000 characters');
  }
  if (!context.json) summary(context, review);
  await confirmed(context, values, `Refuse this request from ${text(review, 'tenant')}?`);
  const response = await context.client
    .request('POST', `${base}/${id}/refuse`, { body: encode({ reason }), expect: [200] })
    .catch(reviewRefusal);
  if (context.json) return emit(response.body);
  context.stdout(`refused the request from ${text(response.body, 'tenant')}`);
}
