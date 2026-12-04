// Writes the app's Eachform contract bundle for the runtime's local config, and the Capability
// Catalog derived from the same registrations (what feature plans may use):
//   pnpm eachform:contract           write eachform/contracts/fieldservice.{contract,catalog}.json
//   pnpm eachform:contract --check   fail if either committed file differs from src/server/eachform.ts
import { fileURLToPath } from 'node:url';

import { eachform } from '../server/eachform.ts';

const file = fileURLToPath(
  new URL('../../eachform/contracts/fieldservice.contract.json', import.meta.url),
);

const catalogFile = fileURLToPath(
  new URL('../../eachform/contracts/fieldservice.catalog.json', import.meta.url),
);

if (process.argv.includes('--check')) {
  // Canonical JSON (RFC 8785) comparison, so formatting doesn't matter.
  const checks = [
    [file, await eachform.checkContract(file)],
    [catalogFile, await eachform.checkCatalog(catalogFile)],
  ] as const;
  for (const [path, { upToDate, digest }] of checks) {
    if (upToDate) console.log(`${digest}  ${path} is up to date`);
    else console.error(`${path} is out of date; run \`mise run refapp:contract\``);
  }
  process.exitCode = checks.every(([, check]) => check.upToDate) ? 0 : 1;
} else {
  const { digest, warnings } = await eachform.writeContract(file);
  for (const warning of warnings) console.warn(warning);
  console.log(`${digest}  ${file}`);
  const catalog = await eachform.writeCatalog(catalogFile);
  for (const diagnostic of catalog.catalog.diagnostics) {
    console.warn(
      `${diagnostic.severity} ${diagnostic.code} ${diagnostic.capability}: ${diagnostic.message}`,
    );
  }
  console.log(`${catalog.digest}  ${catalogFile}`);
}
