/**
 * Runs the host-SDK conformance suite (`protocol/fixtures/host-sdk/`) against the TypeScript SDK:
 * every case file is valid against its schema, and the SDK still gives every recorded
 * expectation. A failure here is either an SDK regression or an intended change; for the latter,
 * regenerate (`scripts/generate.ts`) and review the diff, since every other SDK must follow.
 */

import { readdirSync } from 'node:fs';

import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import { contractProblems, contractResult } from './contract.ts';
import { OPERATION_FILES, STUDIO_FILE, SUITE_URL, VALUES_FILES, readJson } from './fixtures.ts';
import type { ContractSuite, OperationSuite, ValuesSuite } from './fixtures.ts';
import { operationProblems } from './operation-expect.ts';
import { runOperation } from './operations.ts';
import { mismatches } from './placeholders.ts';
import { studioProblems } from './studio-expect.ts';
import { runStudio } from './studio.ts';
import type { StudioSuite } from './studio.ts';
import { expectKey, valueResult } from './values.ts';

const CASE_FILES = ['contract.json', ...OPERATION_FILES, STUDIO_FILE, ...VALUES_FILES];

function jsonFiles(folder: string): string[] {
  return readdirSync(new URL(folder, SUITE_URL))
    .filter((file) => file.endsWith('.json'))
    .map((file) => `${folder}${file}`)
    .toSorted();
}

describe('host-sdk case files', () => {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const validateCases = ajv.compile(readJson('schemas/cases.schema.json'));
  const validateRegistrations = ajv.compile(readJson('schemas/registrations.schema.json'));

  it('lists every case file the folder holds', () => {
    const present = [
      ...readdirSync(SUITE_URL).filter((file) => file.endsWith('.json')),
      ...jsonFiles('values/'),
    ].toSorted();
    expect(present).toEqual(CASE_FILES.toSorted());
  });

  it.each(CASE_FILES)('%s is a valid case file', (file) => {
    const valid = validateCases(readJson(file));
    expect(valid ? [] : validateCases.errors).toEqual([]);
  });

  it.each(jsonFiles('registrations/'))('%s is a valid registrations document', (file) => {
    const valid = validateRegistrations(readJson(file));
    expect(valid ? [] : validateRegistrations.errors).toEqual([]);
  });

  it('names only registrations documents that exist', () => {
    const known = new Set(
      jsonFiles('registrations/').map((file) =>
        file.slice('registrations/'.length, -'.json'.length),
      ),
    );
    const named = [
      ...readJson<ContractSuite>('contract.json').cases,
      ...OPERATION_FILES.flatMap((file) => readJson<OperationSuite>(file).cases),
      ...readJson<StudioSuite>(STUDIO_FILE).cases,
    ].map((test) => test.registrations);
    expect(named.filter((name) => !known.has(name))).toEqual([]);
  });
});

describe('contract cases', () => {
  const suite = readJson<ContractSuite>('contract.json');
  it.each(suite.cases.map((test) => [test.name, test] as const))('%s', (_name, test) => {
    expect(contractProblems(test, contractResult(test))).toEqual([]);
  });
});

describe.each(OPERATION_FILES)('%s', (file) => {
  const suite = readJson<OperationSuite>(file);
  it.each(suite.cases.map((test) => [test.name, test] as const))('%s', async (_name, test) => {
    expect(operationProblems(suite, test, await runOperation(suite, test))).toEqual([]);
  });
});

describe('studio.json', () => {
  const suite = readJson<StudioSuite>(STUDIO_FILE);
  it.each(suite.cases.map((test) => [test.name, test] as const))('%s', async (_name, test) => {
    expect(studioProblems(test, await runStudio(suite, test))).toEqual([]);
  });
});

describe.each(VALUES_FILES)('%s', (file) => {
  const suite = readJson<ValuesSuite>(file);
  it.each(suite.cases.map((test) => [test.name, test] as const))('%s', (_name, test) => {
    const key = expectKey(suite.function, test);
    expect(Object.hasOwn(test, key), `no ${key}: run the generator`).toBe(true);
    const actual = valueResult(suite.function, test);
    expect(mismatches(test[key], actual, new Map(), key)).toEqual([]);
  });
});
