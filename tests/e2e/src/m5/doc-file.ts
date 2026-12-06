// Writes a committed M5′ document (freeze manifest, report) in the repo's format, so the owner can
// commit it as written and `mise run check` (oxfmt) still passes.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

import { REPO } from '../managed/service.ts';

export function writeDoc(path: string, content: string): void {
  writeFileSync(path, content);
  execFileSync('pnpm', ['exec', 'oxfmt', '--write', path], { cwd: REPO, stdio: 'ignore' });
}
