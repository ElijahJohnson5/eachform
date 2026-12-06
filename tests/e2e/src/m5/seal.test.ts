// Sealing the held-out request: only a salted commitment is written, the text must live outside
// the repository, and opening checks the text against the seal.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { REPO } from '../managed/service.ts';
import { assertOutsideRepo, commitment, openSealed, sealFile, verify } from './seal.ts';

const REQUEST = 'When a commercial job is completed, ask the customer for a rating and show it.\n';

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'm5-seal-'));
  const text = join(dir, 'held-out.txt');
  writeFileSync(text, REQUEST);
  return { dir, text, seal: join(dir, 'seal.json'), opened: join(dir, 'opened.json') };
}

describe('held-out seal', () => {
  it('writes a salted commitment, never the text', () => {
    const files = scratch();
    // The repository check runs against a stand-in repository so the test needs no real path.
    const seal = sealFile(files.text, files.seal, join(files.dir, 'repo'));
    const written = readFileSync(files.seal, 'utf8');
    expect(written).not.toContain('commercial');
    expect(seal.digest).toBe(commitment(seal.salt, REQUEST));
    expect(seal.salt).toMatch(/^[0-9a-f]{32}$/);
  });

  it('refuses a text file inside the repository, and a second seal', () => {
    expect(() => assertOutsideRepo(`${REPO}docs/m5/held-out.txt`)).toThrow(/inside the repository/);
    expect(() => assertOutsideRepo(REPO)).toThrow(/inside the repository/);
    expect(() => assertOutsideRepo('/tmp/held-out.txt')).not.toThrow();
    const files = scratch();
    sealFile(files.text, files.seal, join(files.dir, 'repo'));
    expect(() => sealFile(files.text, files.seal, join(files.dir, 'repo'))).toThrow(
      /sealed already/,
    );
  });

  it('opens a matching text, keeps the first opening time, and refuses an edited one', () => {
    const files = scratch();
    sealFile(files.text, files.seal, join(files.dir, 'repo'));
    const first = openSealed(
      files.text,
      files.seal,
      files.opened,
      new Date('2026-12-06T10:00:00Z'),
    );
    expect(first.text).toBe(REQUEST.trimEnd());
    const again = openSealed(
      files.text,
      files.seal,
      files.opened,
      new Date('2026-12-06T11:00:00Z'),
    );
    expect(again.opened.openedAt).toBe('2026-12-06T10:00:00.000Z');
    writeFileSync(files.text, `${REQUEST} And text them.`);
    expect(() => openSealed(files.text, files.seal, files.opened)).toThrow(
      /does not match its seal/,
    );
  });

  it('ignores line endings and trailing whitespace', () => {
    const files = scratch();
    const seal = sealFile(files.text, files.seal, join(files.dir, 'repo'));
    expect(() => verify(seal, `${REQUEST.trimEnd().replaceAll('\n', '\r\n')}\r\n\n`)).not.toThrow();
  });
});
