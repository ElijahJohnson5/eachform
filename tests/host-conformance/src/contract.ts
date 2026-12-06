/**
 * The contract cases (`protocol/fixtures/host-sdk/contract.json`): registrations in, the
 * canonical `contract-bundle` and `capability-catalog` and their `sha256:` digests out, or a
 * refusal.
 */

import { canonicalize } from '@eachform/protocol';

import { registrations } from './fixtures.ts';
import type { ContractCase } from './fixtures.ts';
import { serverFor } from './registrations.ts';

const SILENT = { debug() {}, info() {}, warn() {}, error() {} };

/** What the TS SDK exports for a case: canonical JSON texts and digests, or a refusal. */
export type ContractResult =
  | { readonly refused: true; readonly error: string }
  | {
      readonly refused: false;
      readonly contract: { readonly canonicalJson: string; readonly digest: string };
      readonly catalog: { readonly canonicalJson: string; readonly digest: string };
    };

export function contractResult(test: ContractCase): ContractResult {
  try {
    const server = serverFor(registrations(test.registrations), { logger: SILENT });
    const contract = server.exportContract();
    const catalog = server.exportCatalog();
    return {
      refused: false,
      contract: { canonicalJson: contract.canonicalJson, digest: contract.digest },
      catalog: { canonicalJson: catalog.canonicalJson, digest: catalog.digest },
    };
  } catch (error) {
    return { refused: true, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The case's `expect` for a result. */
export function contractExpectation(result: ContractResult): NonNullable<ContractCase['expect']> {
  if (result.refused) return { refused: true };
  return {
    contract: { digest: result.contract.digest, bundle: JSON.parse(result.contract.canonicalJson) },
    catalog: { digest: result.catalog.digest, catalog: JSON.parse(result.catalog.canonicalJson) },
  };
}

/** Where a result differs from the case's `expect` (byte-exact canonical JSON and digests). */
export function contractProblems(test: ContractCase, result: ContractResult): string[] {
  const expect = test.expect;
  if (expect === undefined) return ['no expectation: run the generator'];
  if ('refused' in expect) {
    return result.refused ? [] : ['the SDK accepted registrations the case says it refuses'];
  }
  if (result.refused) return [`the SDK refused: ${result.error}`];
  const problems: string[] = [];
  const pairs = [
    ['contract', expect.contract.bundle, expect.contract.digest, result.contract],
    ['catalog', expect.catalog.catalog, expect.catalog.digest, result.catalog],
  ] as const;
  for (const [name, document, digest, actual] of pairs) {
    if (canonicalize(document) !== actual.canonicalJson) {
      problems.push(`${name}: canonical JSON differs`);
    }
    if (digest !== actual.digest)
      problems.push(`${name}: digest ${actual.digest}, expected ${digest}`);
  }
  return problems;
}
