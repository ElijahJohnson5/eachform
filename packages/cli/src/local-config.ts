/**
 * Pins a runtime local installation config (`eachform.local.json`, protocol "Local installation
 * config") to the files it names: `contractDigest` becomes the digest of the contract and every
 * feature's `manifestDigest` the digest of `<bundle>/manifest.json` (RFC 8785 canonical JSON, so
 * formatting does not matter). The runtime then refuses a contract or manifest swapped after this
 * step. `eachform dev pin` and `eachform dev up` use it; hosts no longer carry their own copy.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { ProtocolError, digestJson, parseDocument } from '@eachform/protocol';
import type { DocumentName, LocalFeatureSource, LocalInstallationConfig } from '@eachform/protocol';

import { CliError, printable } from './errors.ts';

async function readDocument<N extends DocumentName>(name: N, path: string) {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(path);
  } catch {
    throw new CliError(`cannot read ${path}`);
  }
  try {
    return parseDocument(name, bytes);
  } catch (error) {
    const detail = error instanceof ProtocolError ? `${error.stage}: ${error.message}` : 'invalid';
    throw new CliError(`${path} is not a valid ${name} (${printable(detail, 300)})`);
  }
}

/** The pinned form of a local installation config (the file is not written). */
export async function pinnedLocalConfig(file: string): Promise<LocalInstallationConfig> {
  const dir = dirname(file);
  const config = await readDocument('local-installation-config', file);
  const contract = await readDocument('contract-bundle', join(dir, config.contract));
  const entries = await Promise.all(
    Object.entries(config.features).map(
      async ([id, feature]): Promise<[string, LocalFeatureSource]> => {
        if (feature === undefined) throw new CliError(`${file}: feature ${id} has no source`);
        const manifest = await readDocument(
          'feature-manifest',
          join(dir, feature.bundle, 'manifest.json'),
        );
        return [id, { ...feature, manifestDigest: digestJson(manifest) }];
      },
    ),
  );
  const pinned: LocalInstallationConfig = {
    ...config,
    contractDigest: digestJson(contract),
    features: Object.fromEntries(entries),
  };
  // Validated again: a pin is only useful on a config the runtime will accept.
  parseDocument('local-installation-config', JSON.stringify(pinned));
  return pinned;
}

/** Pins `file` in place and returns the pinned config. */
export async function pinLocalConfig(file: string): Promise<LocalInstallationConfig> {
  const pinned = await pinnedLocalConfig(file);
  await writeFile(file, `${JSON.stringify(pinned, null, 2)}\n`);
  return pinned;
}

/** `digest  name` lines for the pins of a config. */
export function pinLines(config: LocalInstallationConfig): string[] {
  return [
    `${config.contractDigest ?? '(unpinned)'}  contract`,
    ...Object.entries(config.features).map(
      ([id, feature]) => `${feature?.manifestDigest ?? '(unpinned)'}  ${id}`,
    ),
  ];
}
