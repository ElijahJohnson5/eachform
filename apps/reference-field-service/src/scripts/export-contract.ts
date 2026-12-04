// Writes the app's Eachform contract bundle for the runtime's local config:
//   pnpm eachform:contract           write adaptive/contracts/fieldservice.contract.json
//   pnpm eachform:contract --check   fail if the committed file differs from src/server/eachform.ts
import { fileURLToPath } from 'node:url';

import { eachform } from '../server/eachform.ts';

const file = fileURLToPath(
  new URL('../../adaptive/contracts/fieldservice.contract.json', import.meta.url),
);

if (process.argv.includes('--check')) {
  // Canonical JSON (RFC 8785) comparison, so formatting doesn't matter.
  const { upToDate, digest } = await eachform.checkContract(file);
  if (upToDate) console.log(`${digest}  ${file} is up to date`);
  else console.error(`${file} is out of date; run \`mise run refapp:contract\``);
  process.exitCode = upToDate ? 0 : 1;
} else {
  const { digest, warnings } = await eachform.writeContract(file);
  for (const warning of warnings) console.warn(warning);
  console.log(`${digest}  ${file}`);
}
