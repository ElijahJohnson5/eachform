/**
 * The `source-bundle` of a lowered plan, in memory (ADR-0024): what `eachform feature push` packs
 * from the directory `eachform plan build` writes, byte for byte, without touching the
 * filesystem. The Studio draft build sends it to the control plane; the build worker's Declared
 * recipe passes its manifest through, so the artifact's manifest digest is the lowering's.
 */

import { base64Encode, canonicalBytes, digestJson, parseDocument } from '@eachform/protocol';
import type { SourceBundle } from '@eachform/protocol';

import type { LoweredBundle } from './lower.ts';

export interface LoweredSource {
  readonly bundle: SourceBundle;
  /** `digestJson(bundle)`: the build's source digest. */
  readonly sourceDigest: string;
}

/**
 * Packs a lowered bundle as a validated source bundle of its feature.
 *
 * @throws {ProtocolError} when the files do not make a valid source bundle (sizes, paths)
 */
export function loweredSource(lowered: LoweredBundle): LoweredSource {
  const encoder = new TextEncoder();
  const files = Object.fromEntries(
    lowered.files
      .map((file) => [file.path, base64Encode(encoder.encode(file.text))] as const)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const bundle = parseDocument(
    'source-bundle',
    canonicalBytes({ protocol: 1, feature: lowered.manifest.id, files }),
  );
  return { bundle, sourceDigest: digestJson(bundle) };
}
