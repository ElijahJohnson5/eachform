/**
 * A minimal reader for POSIX (ustar) tar archives: enough to read a few small members of a
 * `docker save` archive or the files of an npm package tarball. Regular files only; GNU long
 * names (`L`) and PAX `path` records are honoured, everything else is skipped. Member contents
 * are read only when the caller wants them, so a large archive is never loaded whole.
 */

import { open } from 'node:fs/promises';

import { CliError } from './errors.ts';

const BLOCK = 512;

/** One regular file in an archive. */
export interface TarMember {
  readonly name: string;
  readonly size: number;
  /** Byte offset of the contents in the archive. */
  readonly offset: number;
}

function text(header: Uint8Array, start: number, length: number): string {
  const field = header.subarray(start, start + length);
  const end = field.indexOf(0);
  return Buffer.from(end === -1 ? field : field.subarray(0, end)).toString('utf8');
}

function octal(header: Uint8Array, start: number, length: number, what: string): number {
  const raw = text(header, start, length).trim();
  if (!/^[0-7]{1,12}$/u.test(raw)) throw new CliError(`${what}: malformed tar header`);
  return Number.parseInt(raw, 8);
}

function isZero(block: Uint8Array): boolean {
  return block.every((byte) => byte === 0);
}

function paxPath(record: string): string | undefined {
  for (const line of record.split('\n')) {
    const match = /^\d+ path=(.*)$/u.exec(line);
    if (match?.[1] !== undefined) return match[1];
  }
  return undefined;
}

/** A source of archive bytes: a file on disk or a buffer (a decompressed npm tarball). */
interface Source {
  read(offset: number, length: number): Promise<Uint8Array>;
  readonly size: number;
}

async function scan(source: Source, what: string): Promise<TarMember[]> {
  const members: TarMember[] = [];
  let offset = 0;
  let longName: string | undefined;
  while (offset + BLOCK <= source.size) {
    // oxlint-disable-next-line no-await-in-loop -- headers are sequential
    const header = await source.read(offset, BLOCK);
    if (isZero(header)) break;
    const size = octal(header, 124, 12, what);
    const type = String.fromCharCode(header[156] ?? 0);
    const data = offset + BLOCK;
    const next = data + Math.ceil(size / BLOCK) * BLOCK;
    if (next > source.size) throw new CliError(`${what}: truncated tar archive`);
    if (type === 'L' || type === 'x') {
      if (size > 64 * 1024) throw new CliError(`${what}: oversized tar name record`);
      // oxlint-disable-next-line no-await-in-loop -- headers are sequential
      const body = Buffer.from(await source.read(data, size)).toString('utf8');
      longName = type === 'L' ? body.replace(/\0+$/u, '') : (paxPath(body) ?? longName);
    } else {
      const prefix = text(header, 345, 155);
      const base = text(header, 0, 100);
      const name = longName ?? (prefix === '' ? base : `${prefix}/${base}`);
      longName = undefined;
      if (type === '0' || type === '\0') members.push({ name, size, offset: data });
    }
    offset = next;
  }
  return members;
}

/** An archive open for reading members. Close it when done. */
export interface TarArchive {
  readonly members: readonly TarMember[];
  /** Reads one member's contents (refused above `maxBytes`). */
  read(member: TarMember, maxBytes: number): Promise<Uint8Array>;
  close(): Promise<void>;
}

/** Opens a tar archive on disk and lists its regular files. */
export async function openTar(path: string): Promise<TarArchive> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    const source: Source = {
      size,
      read: async (offset, length) => {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        return buffer.subarray(0, bytesRead);
      },
    };
    const members = await scan(source, path);
    return {
      members,
      read: async (member, maxBytes) => {
        if (member.size > maxBytes) throw new CliError(`${path}: ${member.name} is too large`);
        return source.read(member.offset, member.size);
      },
      close: () => handle.close(),
    };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Every regular file of an in-memory tar archive, with its contents. */
export async function tarFiles(bytes: Uint8Array, what: string): Promise<Map<string, Uint8Array>> {
  const source: Source = {
    size: bytes.length,
    read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length)),
  };
  const members = await scan(source, what);
  return new Map(
    members.map((member) => [
      member.name,
      bytes.subarray(member.offset, member.offset + member.size),
    ]),
  );
}
