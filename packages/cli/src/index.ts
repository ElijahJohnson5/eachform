/**
 * `@adaptive/cli`: the `adaptive` command-line client for the control plane (`bin.ts`), and its
 * building blocks for scripts and tests.
 */

export { CLI_VERSION, USAGE, run, versionBanner } from './cli.ts';
export type { CliIo } from './cli.ts';
export { configPath, readConfig, removeConfig, writeConfig } from './config.ts';
export type { ConfigEnvironment, StoredConfig } from './config.ts';
export { ApiError, CliError, TransportError, UsageError } from './errors.ts';
export { ManagementClient, parseApiUrl } from './http.ts';
export type { ApiResponse, ClientOptions } from './http.ts';
export { MAX_SOURCE_FILES, buildSourceBundle } from './source-bundle.ts';
export type { BuiltBundle } from './source-bundle.ts';
