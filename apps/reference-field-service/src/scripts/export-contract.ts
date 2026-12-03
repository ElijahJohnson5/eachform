// Writes the app's Adaptive contract bundle for the runtime's local config:
//   pnpm adaptive:contract           write adaptive/contracts/fieldservice.contract.json
//   pnpm adaptive:contract --check   fail if the committed file differs from src/server/adaptive.ts
// The comparison is over the canonical JSON (RFC 8785), so formatting doesn't matter.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { canonicalize } from '@adaptive/protocol';

import { adaptive } from '../server/adaptive.ts';

const file = fileURLToPath(
  new URL('../../adaptive/contracts/fieldservice.contract.json', import.meta.url),
);

if (process.argv.includes('--check')) {
  const { canonicalJson, digest } = adaptive.exportContract();
  let committed: string;
  try {
    committed = canonicalize(JSON.parse(await readFile(file, 'utf8')));
  } catch {
    committed = '';
  }
  if (committed === canonicalJson) {
    console.log(`${digest}  ${file} is up to date`);
  } else {
    console.error(`${file} is out of date; run \`mise run refapp:contract\``);
    process.exitCode = 1;
  }
} else {
  const { digest, warnings } = await adaptive.writeContract(file);
  for (const warning of warnings) console.warn(warning);
  console.log(`${digest}  ${file}`);
}
