/**
 * The plan checker's pins (ADR-0015): the catalog was exported from the given contract, and the
 * plan pins exactly the catalog and contract it is checked against.
 */

import type { CapabilityCatalog } from '@eachform/protocol';

import type { CheckContext, Report } from './check-support.ts';

/** The catalog was exported from the given contract (checked before the plan's schema). */
export function checkCatalogContract(
  catalog: CapabilityCatalog,
  contractDigest: string,
  report: Report,
): void {
  if (catalog.contract !== contractDigest) {
    report(
      'plan.pin.catalog_contract_mismatch',
      '',
      `the catalog was exported from contract ${catalog.contract}, not the given ${contractDigest}`,
      'Export the contract and the catalog together from the same host build, then check again.',
    );
  }
}

/** The plan's pins name the given catalog and contract. */
export function checkPins(ctx: CheckContext, catalogDigest: string, contractDigest: string): void {
  const { plan, report } = ctx;
  if (plan.pins.catalog !== catalogDigest) {
    report(
      'plan.pin.stale_catalog',
      '/pins/catalog',
      `the plan was written against catalog ${plan.pins.catalog}; the current catalog is ${catalogDigest}`,
      `Review the plan against the current catalog, then set pins.catalog to ${catalogDigest}.`,
    );
  }
  if (plan.pins.contract !== contractDigest) {
    report(
      'plan.pin.stale_contract',
      '/pins/contract',
      `the plan was written against contract ${plan.pins.contract}; the current contract is ${contractDigest}`,
      `Review the plan against the current contract, then set pins.contract to ${contractDigest}.`,
    );
  }
}
