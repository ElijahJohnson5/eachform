// Writes the app's Adaptive contract bundle for the runtime's local config:
//   pnpm adaptive:contract           write adaptive/contracts/fieldservice.contract.json
//   pnpm adaptive:contract --check   fail if the committed file differs from src/server/adaptive.ts
import { fileURLToPath } from 'node:url';

import { adaptive } from '../server/adaptive.ts';

const file = fileURLToPath(
  new URL('../../adaptive/contracts/fieldservice.contract.json', import.meta.url),
);

if (process.argv.includes('--check')) {
  // Canonical JSON (RFC 8785) comparison, so formatting doesn't matter.
  const { upToDate, digest } = await adaptive.checkContract(file);
  if (upToDate) console.log(`${digest}  ${file} is up to date`);
  else console.error(`${file} is out of date; run \`mise run refapp:contract\``);
  process.exitCode = upToDate ? 0 : 1;
} else {
  const { digest, warnings } = await adaptive.writeContract(file);
  for (const warning of warnings) console.warn(warning);
  console.log(`${digest}  ${file}`);
}
