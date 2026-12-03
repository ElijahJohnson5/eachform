// Cross-language conformance: the same /protocol/fixtures files are asserted here and in
// crates/protocol/tests/conformance.rs. Both must accept every valid fixture with the recorded
// digest and reject every invalid fixture at the recorded stage.

import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  DOCUMENT_NAMES,
  canonicalBytes,
  canonicalize,
  digestJson,
  parseDocument,
  validateValue,
} from './index.ts';
import type { DocumentName, GuardEnvelope, GuardResult, JobBeforeCompleteInput } from './index.ts';
import { stageOf } from './testing.ts';

const fixturesUrl = new URL('../../../protocol/fixtures/', import.meta.url);
const read = (path: string): Uint8Array => readFileSync(new URL(path, fixturesUrl));
const readText = (path: string): string => readFileSync(new URL(path, fixturesUrl), 'utf8');

interface Expectations {
  valid: Record<string, { digest: string }>;
  invalid: Record<string, { stage: string; reason: string }>;
}
interface RawCase {
  name: string;
  document: string;
  hex: string;
  stage: string | null;
  canonical?: string;
}
interface GuardCases {
  hook: string;
  hookVersion: string;
  cases: Record<string, GuardResult>;
}

const expectations: Expectations = JSON.parse(readText('expectations.json'));
const raw: { cases: RawCase[] } = JSON.parse(readText('raw/parse.json'));
const guards: GuardCases = JSON.parse(readText('guards/installation-compliance.json'));

function documentName(name: string): DocumentName {
  const found = DOCUMENT_NAMES.find((known) => known === name);
  if (!found) throw new Error(`unknown document ${name}`);
  return found;
}

function listFixtures(kind: 'valid' | 'invalid'): string[] {
  return readdirSync(new URL(`${kind}/`, fixturesUrl)).flatMap((doc) =>
    readdirSync(new URL(`${kind}/${doc}/`, fixturesUrl)).map((file) => `${kind}/${doc}/${file}`),
  );
}

const documentOf = (path: string): DocumentName => documentName(path.split('/')[1] ?? '');

function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}

function parse(c: RawCase): unknown {
  return parseDocument(documentName(c.document), fromHex(c.hex));
}

/** Tentative reference rule for the installation-compliance guard (spec §12). */
function referenceRule({ job, evidence }: JobBeforeCompleteInput): GuardResult {
  if (job.kind === 'commercial' && job.valueCents > 500_000) {
    if (evidence.verifiedPhotoRefs.length < 3) {
      return { allowed: false, reasonCode: 'compliance.photos_missing' };
    }
    if (!evidence.checklistComplete) {
      return { allowed: false, reasonCode: 'compliance.checklist_incomplete' };
    }
    if (evidence.supervisorApproval?.approved !== true) {
      return { allowed: false, reasonCode: 'compliance.supervisor_approval_missing' };
    }
  }
  return { allowed: true };
}

describe('fixture inventory', () => {
  it('lists every fixture file in expectations.json and nothing else', () => {
    expect(listFixtures('valid').toSorted()).toEqual(Object.keys(expectations.valid).toSorted());
    expect(listFixtures('invalid').toSorted()).toEqual(
      Object.keys(expectations.invalid).toSorted(),
    );
  });

  it('has fixtures for every document', () => {
    for (const name of DOCUMENT_NAMES) {
      expect(listFixtures('valid').some((path) => documentOf(path) === name)).toBe(true);
      expect(listFixtures('invalid').some((path) => documentOf(path) === name)).toBe(true);
    }
  });
});

describe('valid fixtures', () => {
  it.each(Object.entries(expectations.valid))('%s', (path, { digest }) => {
    const name = documentOf(path);
    const value = parseDocument(name, read(path));
    expect(digestJson(value)).toBe(digest);
    // The canonical form is itself a valid document with the same digest.
    const canonical = parseDocument(name, canonicalBytes(value));
    expect(canonicalize(canonical)).toBe(canonicalize(value));
  });
});

describe('invalid fixtures', () => {
  it.each(Object.entries(expectations.invalid))('%s', (path, { stage }) => {
    expect(stageOf(() => parseDocument(documentOf(path), read(path)))).toBe(stage);
  });
});

describe('raw parse vectors', () => {
  const rejected = raw.cases.filter((c) => c.stage !== null);
  const accepted = raw.cases.filter((c) => c.stage === null);

  it.each(rejected.map((c) => [c.name, c] as const))('rejects %s', (_name, c) => {
    expect(stageOf(() => parse(c))).toBe(c.stage);
  });

  it.each(accepted.map((c) => [c.name, c] as const))('accepts %s', (_name, c) => {
    expect(canonicalize(parse(c))).toBe(c.canonical);
  });
});

describe('installation-compliance guard cases', () => {
  const envelopes = Object.keys(expectations.valid).filter((path) => {
    if (documentOf(path) !== 'guard-envelope') return false;
    const envelope: GuardEnvelope = JSON.parse(readText(path));
    return envelope.hook === guards.hook && envelope.hookVersion === guards.hookVersion;
  });

  it('covers every job.beforeComplete 1.0.0 envelope fixture', () => {
    expect(Object.keys(guards.cases).toSorted()).toEqual(envelopes.toSorted());
  });

  it('includes the 500000 / 500001 cent boundary', () => {
    const at = guards.cases['valid/guard-envelope/jbc-commercial-500000-no-evidence.json'];
    const over = guards.cases['valid/guard-envelope/jbc-commercial-500001-no-evidence.json'];
    expect(at).toEqual({ allowed: true });
    expect(over).toEqual({ allowed: false, reasonCode: 'compliance.photos_missing' });
  });

  it.each(Object.entries(guards.cases))('%s', (path, expected) => {
    const envelope = parseDocument('guard-envelope', read(path));
    const input: unknown = envelope.input;
    validateValue('job.beforeComplete@1.0.0.input', input);
    expect(referenceRule(input)).toEqual(expected);
    validateValue('guard-result', expected);
  });
});
