// The sealed held-out request (adaptive experience plan §14): the owner writes it before the run,
// outside the repository, and commits only a salted SHA-256 commitment. At run time `open` checks
// the text against the commitment and records when it was opened. Nobody preparing the run
// (people or agents) reads the text before then: it never enters the repository.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

import { REPO } from '../managed/service.ts';

export const SEALED_DIR = `${REPO}docs/m5/sealed`;
export const SEAL_FILE = `${SEALED_DIR}/held-out.seal.json`;
export const OPENED_FILE = `${SEALED_DIR}/held-out.opened.json`;
/** Where the text lives by default: the owner's home, never the repository. */
export const DEFAULT_TEXT_FILE = `${homedir()}/.eachform-m5/held-out.txt`;

export interface Seal {
  readonly seal: 1;
  readonly algorithm: 'sha256(salt-hex + "\\n" + text)';
  readonly salt: string;
  readonly digest: string;
  readonly bytes: number;
  readonly sealedAt: string;
}

export interface Opened {
  readonly opened: 1;
  readonly digest: string;
  readonly openedAt: string;
  readonly verified: true;
}

/** The text as sealed: trailing whitespace of the file dropped, line endings normalized. */
export function normalize(text: string): string {
  return text.replaceAll('\r\n', '\n').trimEnd();
}

export function commitment(salt: string, text: string): string {
  return `sha256:${createHash('sha256')
    .update(`${salt}\n${normalize(text)}`)
    .digest('hex')}`;
}

/** Refuses a text file inside the repository (agents and commits could read it there). */
export function assertOutsideRepo(path: string, repo: string = REPO): void {
  const inside = relative(resolve(repo), resolve(path));
  if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) {
    throw new Error(
      `${path} is inside the repository: keep the held-out request outside it (default ${DEFAULT_TEXT_FILE})`,
    );
  }
}

/** Seals `text` (already read from the owner's file). Refuses to overwrite an existing seal. */
export function makeSeal(text: string, now: Date = new Date()): Seal {
  const body = normalize(text);
  if (body.length < 20) throw new Error('the held-out request is too short to be a request');
  const salt = randomBytes(16).toString('hex');
  return {
    seal: 1,
    algorithm: 'sha256(salt-hex + "\\n" + text)',
    salt,
    digest: commitment(salt, body),
    bytes: Buffer.byteLength(body),
    sealedAt: now.toISOString(),
  };
}

/** Checks `text` against `seal`; throws when it does not match (an edited or wrong file). */
export function verify(seal: Seal, text: string): void {
  if (commitment(seal.salt, text) !== seal.digest) {
    throw new Error(
      'the held-out request does not match its seal: the text was changed after sealing, or this is another file',
    );
  }
}

export function readSeal(path: string = SEAL_FILE): Seal | undefined {
  if (!existsSync(path)) return undefined;
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (
    typeof value !== 'object' ||
    value === null ||
    Reflect.get(value, 'seal') !== 1 ||
    typeof Reflect.get(value, 'salt') !== 'string' ||
    typeof Reflect.get(value, 'digest') !== 'string'
  ) {
    throw new Error(`${path} is not a held-out seal`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape checked above
  return value as Seal;
}

export function readOpened(path: string = OPENED_FILE): Opened | undefined {
  if (!existsSync(path)) return undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by openSealed only
  return JSON.parse(readFileSync(path, 'utf8')) as Opened;
}

/** `seal`: reads the owner's file and writes the commitment (never the text). */
export function sealFile(
  textFile: string = DEFAULT_TEXT_FILE,
  sealPath: string = SEAL_FILE,
  repo: string = REPO,
): Seal {
  assertOutsideRepo(textFile, repo);
  if (existsSync(sealPath)) {
    throw new Error(
      `${sealPath} exists: a request is sealed already. Delete it first only if no run has used it.`,
    );
  }
  if (!existsSync(textFile)) {
    throw new Error(`write the held-out request into ${textFile} first (plain text, any length)`);
  }
  const seal = makeSeal(readFileSync(textFile, 'utf8'));
  mkdirSync(dirname(sealPath), { recursive: true });
  writeFileSync(sealPath, `${JSON.stringify(seal, null, 2)}\n`);
  return seal;
}

/** `open`: verifies the owner's file against the seal, records the opening, returns the text. */
export function openSealed(
  textFile: string = DEFAULT_TEXT_FILE,
  sealPath: string = SEAL_FILE,
  openedPath: string = OPENED_FILE,
  now: Date = new Date(),
): { readonly text: string; readonly opened: Opened } {
  const seal = readSeal(sealPath);
  if (seal === undefined) throw new Error(`no seal at ${sealPath}: nothing was sealed`);
  const text = normalize(readFileSync(textFile, 'utf8'));
  verify(seal, text);
  const opened: Opened = {
    opened: 1,
    digest: seal.digest,
    openedAt: readOpened(openedPath)?.openedAt ?? now.toISOString(),
    verified: true,
  };
  writeFileSync(openedPath, `${JSON.stringify(opened, null, 2)}\n`);
  return { text, opened };
}
