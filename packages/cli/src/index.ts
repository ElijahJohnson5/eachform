import { PROTOCOL_VERSION } from '@adaptive/protocol';

/** Returns the CLI version banner. Placeholder until the CLI is implemented. */
export function versionBanner(version: string): string {
  return `adaptive ${version} (protocol ${PROTOCOL_VERSION})`;
}
