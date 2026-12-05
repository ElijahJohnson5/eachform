/**
 * `@eachform/cli`: the `eachform` command-line client for the control plane (`bin.ts`), and its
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
export { DEV_CONFIG, parseDevConfig } from './dev-config.ts';
export type { DevConfig } from './dev-config.ts';
export {
  DEVKIT_MANIFEST,
  inspectImageArchive,
  pinsForKit,
  sha256File,
  verifyFixture,
} from './devkit.ts';
export type { ArchiveImage, DevkitManifest, KitImage, KitPins } from './devkit.ts';
export { pinLocalConfig, pinnedLocalConfig } from './local-config.ts';
export type { BuiltBundle } from './source-bundle.ts';
// The plan checker and lowering live in @eachform/authoring/plan; re-exported unchanged.
export {
  checkPlan,
  lowerPlan,
  pageTree,
  pointerSegment,
  stableJson,
} from '@eachform/authoring/plan';
export type {
  LoweredBundle,
  LoweredFile,
  PlanCheck,
  PlanDiagnostic,
  PlanInputs,
} from '@eachform/authoring/plan';
export { diagnosticLines, planBuild, planCheck } from './plan/commands.ts';
export type { PlanFiles } from './plan/commands.ts';
