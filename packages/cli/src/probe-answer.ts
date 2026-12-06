/**
 * The command probe's answer: the one JSON object a probe command prints on stdout
 * (`packages/cli/eachform-probe.schema.json`, probe version 1):
 *
 * ```json
 * { "probeVersion": 1, "describe": { … }, "contract": { … }, "catalog": { … }, "warnings": [] }
 * ```
 *
 * Checked strictly, since a probe command is the host's code and its answer is input: strict
 * I-JSON (`@eachform/protocol`), no unknown members anywhere, `describe` shaped like
 * `eachform.describe()` of `@eachform/server`, `contract` and `catalog` valid protocol documents
 * (schema, semantics and wire limits) that belong together. Their digests are computed here the
 * way the TS server SDK computes them (sha256 of the RFC 8785 canonical bytes), so `check`
 * compares a command's export exactly as it compares a module's.
 */

import {
  canonicalBytes,
  checkLimits,
  digestJson,
  parseDocument,
  parseJson,
} from '@eachform/protocol';

import { printable } from './errors.ts';
import type { ProbeDescription, ProbeResult } from './probe.ts';

/** The probe version this CLI reads. */
export const PROBE_VERSION = 1;
/** The largest answer, in bytes (a contract and a catalog are at most 1 MiB each, canonical). */
export const MAX_ANSWER_BYTES: number = 8 * 1024 * 1024;

const TOP = ['probeVersion', 'describe', 'contract', 'catalog', 'warnings'] as const;
const DESCRIBE = [
  'appId',
  'environment',
  'basePath',
  'resolver',
  'origins',
  'runtime',
  'storage',
  'audit',
  'installationIndex',
  'guardFleet',
  'studio',
  'registrations',
] as const;
const STUDIO = ['enabled', 'custom', 'environment'] as const;
const REGISTRATIONS = [
  'slots',
  'resources',
  'actions',
  'hooks',
  'pageSurfaces',
  'components',
  'blocks',
  'menus',
  'menuPages',
  'navigablePages',
  'permissions',
] as const;
const RESOLVERS = ['resolveUser', 'resolveContext', 'none'] as const;

/** The members each object of the answer must have (the schema test compares them). */
export const PROBE_KEYS: Readonly<
  Record<'top' | 'required' | 'describe' | 'studio' | 'registrations', readonly string[]>
> = {
  top: TOP,
  required: ['probeVersion', 'describe', 'contract', 'catalog'],
  describe: DESCRIBE,
  studio: STUDIO,
  registrations: REGISTRATIONS,
};

/** A rejected answer; the message names the member. */
class AnswerError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `value` as an object with exactly `keys` (those in `optional` may be absent). */
function exactly(
  value: unknown,
  keys: readonly string[],
  where: string,
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (!isRecord(value)) throw new AnswerError(`${where} must be an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) {
      throw new AnswerError(`${where} has an unknown member "${printable(key, 60)}"`);
    }
  }
  for (const key of keys) {
    if (!optional.includes(key) && !(key in value)) {
      throw new AnswerError(`${where} lacks "${key}"`);
    }
  }
  return value;
}

function text(value: unknown, where: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new AnswerError(`${where} must be a string matching ${String(pattern)}`);
  }
  return value;
}

function flag(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') throw new AnswerError(`${where} must be true or false`);
  return value;
}

const NAME = /^[!-~]{1,200}$/u;

function names(value: unknown, where: string, max = 1000): string[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new AnswerError(`${where} must be a list of at most ${max} names`);
  }
  return value.map((item, index) => text(item, `${where}[${index}]`, NAME));
}

function describeOf(value: unknown): ProbeDescription {
  const describe = exactly(value, DESCRIBE, 'describe');
  const studio = exactly(describe['studio'], STUDIO, 'describe.studio');
  const registrations = exactly(describe['registrations'], REGISTRATIONS, 'describe.registrations');
  const resolver = describe['resolver'];
  if (!RESOLVERS.some((name) => name === resolver)) {
    throw new AnswerError(`describe.resolver must be one of ${RESOLVERS.join(', ')}`);
  }
  return {
    appId: text(describe['appId'], 'describe.appId', NAME),
    environment: text(describe['environment'], 'describe.environment', NAME),
    basePath: text(describe['basePath'], 'describe.basePath', /^\/[!-~]{0,199}$/u),
    resolver: RESOLVERS.find((name) => name === resolver) ?? 'none',
    origins: names(describe['origins'], 'describe.origins', 32),
    runtime: flag(describe['runtime'], 'describe.runtime'),
    storage: flag(describe['storage'], 'describe.storage'),
    audit: flag(describe['audit'], 'describe.audit'),
    installationIndex: flag(describe['installationIndex'], 'describe.installationIndex'),
    guardFleet: names(describe['guardFleet'], 'describe.guardFleet', 64),
    studio: {
      enabled: flag(studio['enabled'], 'describe.studio.enabled'),
      custom: flag(studio['custom'], 'describe.studio.custom'),
      environment: flag(studio['environment'], 'describe.studio.environment'),
    },
    registrations: Object.fromEntries(
      REGISTRATIONS.map((kind) => [
        kind,
        names(registrations[kind], `describe.registrations.${kind}`),
      ]),
    ),
  };
}

function warningsOf(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 500) {
    throw new AnswerError('warnings must be a list of at most 500 strings');
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || item.length > 1000) {
      throw new AnswerError(`warnings[${index}] must be a string of at most 1000 characters`);
    }
    return printable(item, 300);
  });
}

/** A protocol document of the answer, checked as the control plane checks it on the wire. */
function documentOf<N extends 'contract-bundle' | 'capability-catalog'>(
  name: N,
  value: unknown,
  where: string,
): ReturnType<typeof parseDocument<N>> {
  try {
    return parseDocument(name, canonicalBytes(value));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AnswerError(`${where} is not a valid ${name}: ${printable(reason, 400)}`);
  }
}

function answerOf(bytes: Uint8Array): Extract<ProbeResult, { ok: true }> {
  if (bytes.length === 0) throw new AnswerError('it printed nothing on stdout');
  let raw: unknown;
  try {
    checkLimits(bytes, { maxBytes: MAX_ANSWER_BYTES, maxDepth: 66 });
    raw = parseJson(bytes);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new AnswerError(`stdout is not one JSON object: ${printable(reason, 300)}`);
  }
  const answer = exactly(raw, TOP, 'the answer', ['warnings']);
  if (answer['probeVersion'] !== PROBE_VERSION) {
    throw new AnswerError(
      `probeVersion ${printable(JSON.stringify(answer['probeVersion']) ?? '?', 40)} is not supported: this CLI reads probe version ${PROBE_VERSION}`,
    );
  }
  const description = describeOf(answer['describe']);
  const contract = documentOf('contract-bundle', answer['contract'], 'contract');
  const catalog = documentOf('capability-catalog', answer['catalog'], 'catalog');
  const contractDigest = digestJson(contract);
  if (contract.appId !== description.appId || contract.environment !== description.environment) {
    throw new AnswerError(
      `contract is for ${contract.appId}/${contract.environment}, describe says ${description.appId}/${description.environment}`,
    );
  }
  if (catalog.appId !== contract.appId || catalog.environment !== contract.environment) {
    throw new AnswerError(
      `catalog is for ${catalog.appId}/${catalog.environment}, the contract for ${contract.appId}/${contract.environment}`,
    );
  }
  if (catalog.contract !== contractDigest) {
    throw new AnswerError(
      `catalog.contract is ${catalog.contract}, but the contract's digest is ${contractDigest}`,
    );
  }
  return {
    ok: true,
    exportName: 'command',
    description,
    warnings: warningsOf(answer['warnings']),
    contract: { digest: contractDigest, document: contract },
    catalog: {
      digest: digestJson(catalog),
      document: catalog,
      // As the module probe reports them (`probe-child.ts`).
      diagnostics: catalog.diagnostics.map((d) =>
        [d.severity, d.code, d.capability, d.message].map(String).join(' '),
      ),
    },
    users: [],
  };
}

/** Reads a probe command's stdout. Never throws: a bad answer is stage `answer`. */
export function parseProbeAnswer(bytes: Uint8Array): ProbeResult {
  try {
    return answerOf(bytes);
  } catch (error) {
    return {
      ok: false,
      stage: 'answer',
      error:
        error instanceof AnswerError
          ? error.message
          : printable(error instanceof Error ? error.message : String(error), 400),
    };
  }
}
