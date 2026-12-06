/**
 * Runs the operation cases whose name contains the argument against the TS SDK and prints what
 * it logged and answered: `node --conditions=@eachform/source
 * tests/host-conformance/scripts/explain.ts "<part of a case name>"`. For writing new cases.
 */

import { OPERATION_FILES, readJson } from '../src/fixtures.ts';
import type { OperationSuite } from '../src/fixtures.ts';
import { runOperation } from '../src/operations.ts';

const filter = process.argv[2] ?? '';
for (const file of OPERATION_FILES) {
  const suite = readJson<OperationSuite>(file);
  for (const test of suite.cases.filter((candidate) => candidate.name.includes(filter))) {
    // oxlint-disable-next-line no-await-in-loop -- one scripted runtime at a time
    const observed = await runOperation(suite, test);
    console.log(`== ${file}: ${test.name}`);
    for (const line of observed.logs ?? []) console.log(`  log ${line}`);
    const { requests, logs: _logs, ...result } = observed;
    console.log(`  ${requests.length} runtime requests`);
    console.log(`  ${JSON.stringify(result)}`);
  }
}
