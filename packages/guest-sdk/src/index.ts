import { PROTOCOL_VERSION, type ProtocolVersion } from '@eachform/protocol';

export * from './guest.ts';

/** Protocol major version this package targets. */
export const SUPPORTED_PROTOCOL_VERSION: ProtocolVersion = PROTOCOL_VERSION;
