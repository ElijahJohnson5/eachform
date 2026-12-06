/**
 * Regenerates the expectations of the host-SDK conformance cases from the TS SDK, the reference
 * implementation: `pnpm --filter @eachform/host-conformance generate` (or `node
 * --conditions=@eachform/source tests/host-conformance/scripts/generate.ts`), then `mise run
 * fmt`. Inputs (registrations, calls, runtime scripts, values) are written by hand; every
 * `expect` (and each values case's result member) is rewritten. Review the diff: a changed
 * expectation is a changed SDK behaviour that every other SDK must follow.
 */

import { contractExpectation, contractResult } from '../src/contract.ts';
import { OPERATION_FILES, VALUES_FILES, readJson, writeJson } from '../src/fixtures.ts';
import type { ContractSuite, OperationSuite, ValuesSuite } from '../src/fixtures.ts';
import { expectationOf } from '../src/operation-expect.ts';
import { runOperation } from '../src/operations.ts';
import { expectKey, valueResult } from '../src/values.ts';

const contract = readJson<ContractSuite>('contract.json');
const contractCases = [];
for (const test of contract.cases) {
  const result = contractResult(test);
  if (result.refused) console.warn(`${test.name}: refused (${result.error})`);
  contractCases.push({ ...test, expect: contractExpectation(result) });
}
writeJson('contract.json', { ...contract, cases: contractCases });

for (const file of OPERATION_FILES) {
  const suite = readJson<OperationSuite>(file);
  const cases = [];
  for (const test of suite.cases) {
    // oxlint-disable-next-line no-await-in-loop -- one scripted runtime at a time
    const observed = await runOperation(suite, test);
    cases.push({ ...test, expect: expectationOf(suite, test, observed) });
  }
  writeJson(file, { ...suite, cases });
}

for (const file of VALUES_FILES) {
  const suite = readJson<ValuesSuite>(file);
  const cases = [];
  for (const test of suite.cases) {
    cases.push({ ...test, [expectKey(suite.function, test)]: valueResult(suite.function, test) });
  }
  writeJson(file, { ...suite, cases });
}

console.warn('host-sdk expectations regenerated; run `mise run fmt` and review the diff');
