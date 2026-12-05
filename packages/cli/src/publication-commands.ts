/**
 * Studio publishing for providers (ADR-0020): offer a built revision of a provider feature to the
 * environment's Studio tenants with pinned preview data, and decide the tenants' publication
 * requests. An approval names the exact artifact and binding digests the publisher reviewed; the
 * control plane refuses it when anything bound changed since.
 *
 * `publication list|approve|refuse` are deprecated aliases kept for scripts: `eachform reviews`
 * decides by request id and shows what it decides first (ADR-0027).
 */

import { readFileSync } from 'node:fs';

import { check } from './commands.ts';
import type { CommandContext } from './commands.ts';
import { ApiError, CliError, UsageError, printable } from './errors.ts';
import { evidenceFlag } from './evidence-commands.ts';
import { API_OPTIONS, APP_ENV, requiredFlag, stringFlag } from './flags.ts';
import type { CommandSpec, Values } from './flags.ts';

const MAX_FIXTURES_BYTES = 120 * 1024;

export type PublicationCommand =
  | 'studio offer'
  | 'publication list'
  | 'publication approve'
  | 'publication refuse';

export const PUBLICATION_COMMANDS: Readonly<Record<PublicationCommand, CommandSpec>> = {
  'studio offer': {
    positionals: ['build-id'],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      digest: { type: 'string' },
      fixtures: { type: 'string' },
      'catalog-digest': { type: 'string' },
    },
    api: true,
  },
  'publication list': { positionals: [], options: { ...API_OPTIONS, ...APP_ENV }, api: true },
  'publication approve': {
    positionals: ['request-id'],
    options: {
      ...API_OPTIONS,
      ...APP_ENV,
      digest: { type: 'string' },
      binding: { type: 'string' },
      evidence: { type: 'string', multiple: true },
    },
    api: true,
  },
  'publication refuse': {
    positionals: ['request-id'],
    options: { ...API_OPTIONS, ...APP_ENV, reason: { type: 'string' } },
    api: true,
  },
};

export function isPublicationCommand(name: string): name is PublicationCommand {
  return Object.hasOwn(PUBLICATION_COMMANDS, name);
}

const segment = (value: string): string => encodeURIComponent(value);

function text(value: unknown, key: string): string {
  const member = typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  return typeof member === 'string' ? printable(member, 200) : '-';
}

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function readFixtures(path: string): unknown {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new CliError(`cannot read the preview fixtures ${path}`);
  }
  if (bytes.length > MAX_FIXTURES_BYTES) {
    throw new CliError(`the preview fixtures ${path} are larger than ${MAX_FIXTURES_BYTES} bytes`);
  }
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new CliError(`the preview fixtures ${path} are not JSON`);
  }
}

/** A 409 refusal with its code, so scripts can tell stale approvals from other conflicts. */
function refusal(error: unknown): never {
  if (error instanceof ApiError && error.status === 409) {
    const code = error.serverCode === undefined ? '' : ` (${error.serverCode})`;
    throw new CliError(`refused: ${error.serverMessage ?? 'the request changed'}${code}`, {
      traceId: error.traceId,
    });
  }
  throw error;
}

export async function publicationDispatch(
  context: CommandContext,
  name: PublicationCommand,
  positionals: readonly string[],
  values: Values,
): Promise<void> {
  const app = check.app(requiredFlag(values, 'app'));
  const environment = check.environment(requiredFlag(values, 'env'));
  const base = `/apps/${segment(app)}/environments/${segment(environment)}`;
  const [first = ''] = positionals;
  const emit = (value: unknown): void => context.stdout(JSON.stringify(value, null, 2));
  if (name !== 'studio offer') {
    const replacement = name.replace('publication', 'reviews');
    context.stderr(`note: eachform ${name} is deprecated; use eachform ${replacement}`);
  }

  switch (name) {
    case 'studio offer': {
      const buildId = check.uuid(first, 'build id');
      const artifactDigest = check.digest(requiredFlag(values, 'digest'), '--digest');
      const catalog = stringFlag(values, 'catalog-digest');
      const body = {
        buildId,
        artifactDigest,
        fixtures: readFixtures(requiredFlag(values, 'fixtures')),
        ...(catalog === undefined
          ? {}
          : { catalogDigest: check.digest(catalog, '--catalog-digest') }),
      };
      const response = await context.client.request('POST', `${base}/studio-offers`, {
        body: encode(body),
        expect: [200, 201],
      });
      if (context.json) return emit(response.body);
      context.stdout(
        `offered ${text(response.body, 'feature')} ${text(response.body, 'version')} to Studio tenants of ${app}/${environment}`,
      );
      context.stdout(`  offer ${text(response.body, 'id')}`);
      context.stdout(`  fixtures ${text(response.body, 'fixturesDigest')}`);
      return;
    }
    case 'publication list': {
      const response = await context.client.request('GET', `${base}/publication-requests`, {
        expect: [200],
      });
      if (context.json) return emit(response.body);
      const items: unknown =
        typeof response.body === 'object' && response.body !== null
          ? Reflect.get(response.body, 'requests')
          : undefined;
      if (!Array.isArray(items) || items.length === 0) {
        context.stdout(`no publication requests in ${app}/${environment}`);
        return;
      }
      // ORIGIN: `offer` (a provider build) or `studio_draft` (a tenant's own draft, ADR-0024).
      context.stdout('REQUEST  STATE  TENANT  FEATURE  VERSION  ORIGIN  ARTIFACT  BINDING');
      for (const item of items) {
        context.stdout(
          [
            'id',
            'state',
            'tenant',
            'feature',
            'version',
            'origin',
            'artifactDigest',
            'bindingDigest',
          ]
            .map((key) => text(item, key))
            .join('  '),
        );
      }
      return;
    }
    case 'publication approve': {
      const id = check.uuid(first, 'request id');
      const evidence = evidenceFlag(values);
      const body = {
        artifactDigest: check.digest(requiredFlag(values, 'digest'), '--digest'),
        bindingDigest: check.digest(requiredFlag(values, 'binding'), '--binding'),
        ...(evidence.length > 0 ? { evidence } : {}),
      };
      const response = await context.client
        .request('POST', `${base}/publication-requests/${id}/approve`, {
          body: encode(body),
          expect: [200],
        })
        .catch(refusal);
      if (context.json) return emit(response.body);
      context.stdout(
        `approved ${text(response.body, 'feature')} ${text(response.body, 'version')} for ${text(response.body, 'tenant')}: signed and installed (a new generation)`,
      );
      return;
    }
    case 'publication refuse': {
      const id = check.uuid(first, 'request id');
      const reason = requiredFlag(values, 'reason').trim();
      if (reason.length === 0 || reason.length > 1000) {
        throw new UsageError('--reason must be 1 to 1000 characters');
      }
      const response = await context.client
        .request('POST', `${base}/publication-requests/${id}/refuse`, {
          body: encode({ reason }),
          expect: [200],
        })
        .catch(refusal);
      if (context.json) return emit(response.body);
      context.stdout(`refused the request from ${text(response.body, 'tenant')}`);
      return;
    }
    default:
      throw new UsageError('unknown command');
  }
}
