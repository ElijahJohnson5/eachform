/**
 * Protocol major version spoken by this package.
 *
 * Placeholder until WP-C generates wire types from `/protocol/schemas`.
 */
export const PROTOCOL_VERSION = 1 as const;

export type ProtocolVersion = typeof PROTOCOL_VERSION;
