/**
 * Canonical wire types and validation for the adaptive protocol.
 */

export type { Digest } from './canonical.ts';
export {
  DIGEST_PREFIX,
  canonicalBytes,
  canonicalize,
  digestBytes,
  digestJson,
} from './canonical.ts';

/** Protocol major version spoken by this package. */
export const PROTOCOL_VERSION = 1 as const;

export type ProtocolVersion = typeof PROTOCOL_VERSION;
