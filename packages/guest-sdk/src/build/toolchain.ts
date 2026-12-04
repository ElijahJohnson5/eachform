/**
 * The pinned guest toolchain (security review finding 12).
 *
 * The guard build never looks a compiler up on `PATH`. Each tool comes from an explicit install
 * directory (set by mise from `mise where <tool>`, see the `guests:build` and `ts:test` tasks), and
 * every binary the build executes must match a sha256 checked in below before it is used.
 *
 * Where the hashes come from: for each platform, the upstream release archive was downloaded,
 * checked against the `.sha256` file the project publishes next to it on its GitHub release (the
 * same values GitHub reports as the asset digest, and the checksums in `mise.lock`), then extracted;
 * the values below are sha256 of the extracted binaries. Steps and archive hashes:
 * docs/phase0/sandbox.md §1. Updating a tool means updating `mise.toml`, `mise.lock` and this table.
 */
import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

import { GuardBuildError } from './errors.ts';

/** `${process.platform}-${process.arch}` */
export type ToolchainPlatform = 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64';

export interface PinnedTool {
  /** Upstream version, for messages. */
  readonly version: string;
  /** Environment variable holding the tool's absolute install directory. */
  readonly dirEnv: string;
  /** Per platform: install-dir-relative path of every file the build executes or loads → sha256. */
  readonly files: Readonly<Partial<Record<ToolchainPlatform, Readonly<Record<string, string>>>>>;
}

export interface ToolchainManifest {
  /** Extism JS PDK compiler (`extism-js`, bundles QuickJS and Wizer). */
  readonly extismJs: PinnedTool;
  /** Binaryen (`wasm-merge`, `wasm-opt`), which `extism-js` runs by name. */
  readonly binaryen: PinnedTool;
}

/** Checked-in expected hashes. Must match `mise.toml` / `mise.lock`. */
export const GUEST_TOOLCHAIN: ToolchainManifest = {
  extismJs: {
    version: 'extism/js-pdk 1.7.0',
    dirEnv: 'EACHFORM_GUEST_EXTISM_JS_DIR',
    files: {
      'linux-x64': {
        'extism-js': 'bf15c04c89976431fd05f285e2d20c0f4de379308699be394097fac8321bc377',
      },
      'linux-arm64': {
        'extism-js': 'a1993ddd49fd39ce53c9308bb80b8c6da4ade045402375dfc18a059228c52cb9',
      },
      'darwin-x64': {
        'extism-js': '938e9727735811e2214fc991214b11dfa2591d98fa0c286df16319c34764c559',
      },
      'darwin-arm64': {
        'extism-js': 'e113a396c950a68b81f5acb2f3c42d7bc389996197bd58a16da6f9e1ca5731c3',
      },
    },
  },
  binaryen: {
    version: 'WebAssembly/binaryen version_133',
    dirEnv: 'EACHFORM_GUEST_BINARYEN_DIR',
    files: {
      'linux-x64': {
        'bin/wasm-merge': '4b55992e09b833bcc6719dbc0540783dfdb05dba319c03eb1059ade20211c957',
        'bin/wasm-opt': '8f25e9fd5db0fc5f210003aaa432922feb2e52d309e430def2f929e34da9466b',
      },
      'linux-arm64': {
        'bin/wasm-merge': '4b000fc39b1cf0f5a49bc09a043839d0e034cd93ae7bd6e2809543254e959ecf',
        'bin/wasm-opt': 'e5a823487bb83ed522625cc5d9c383e94e0479bfdb1ba387a387505df27daa6a',
      },
      // The macOS builds link lib/libbinaryen.dylib dynamically.
      'darwin-x64': {
        'bin/wasm-merge': 'ced52080987874f99b96abe15a3a7b5cb3c72f661a8413daea09a8a379d512b9',
        'bin/wasm-opt': 'e26344b1d0d0986ac4a1090f58e478470eb2a52ba0625ae9a0f880511bb31d51',
        'lib/libbinaryen.dylib': '26388343133e968f58c18807552b83c43944d11cf512e3920798890adc554f38',
      },
      'darwin-arm64': {
        'bin/wasm-merge': 'c41e8ffbed5ff46448109fa286e1e97ac55623648f1f3428652887b47a8b699f',
        'bin/wasm-opt': '81041e09f332df94db1c2009a64d8f3b85f0431a2c920ccd014d3ceebb343402',
        'lib/libbinaryen.dylib': '61055e190d84d5db6d1dec63456e0c24dad324ecfd4d2e23740dca217ed89e5a',
      },
    },
  },
};

/** Verified absolute paths the build may execute. */
export interface GuestToolchain {
  /** The `extism-js` binary. */
  readonly extismJs: string;
  /** Binaryen's `bin` directory: the compiler's entire `PATH` (it runs `wasm-merge` by name). */
  readonly binaryenBin: string;
  /** Binaryen's `wasm-opt`, which the build runs itself. */
  readonly wasmOpt: string;
}

export interface ResolveToolchainOptions {
  /** Install directories; default: the manifest's `dirEnv` variables from `env`. */
  readonly extismJsDir?: string;
  readonly binaryenDir?: string;
  /** Default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Default `GUEST_TOOLCHAIN`. */
  readonly manifest?: ToolchainManifest;
}

const PLATFORMS: readonly ToolchainPlatform[] = [
  'linux-x64',
  'linux-arm64',
  'darwin-x64',
  'darwin-arm64',
];

function isToolchainPlatform(platform: string): platform is ToolchainPlatform {
  return (PLATFORMS as readonly string[]).includes(platform);
}

/** The current host's platform key, or `undefined` when no toolchain is pinned for it. */
export function currentToolchainPlatform(): ToolchainPlatform | undefined {
  const platform = `${process.platform}-${process.arch}`;
  return isToolchainPlatform(platform) ? platform : undefined;
}

async function sha256File(file: string): Promise<string> {
  // The binaries are ~20 MB; reading them whole is simpler than streaming.
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
}

/** Hashed files by real path: `{ stat key, sha256 }`; rehashed when size, times or inode change. */
const hashed = new Map<string, { readonly key: string; readonly sha256: string }>();

function statKey(info: { size: number; mtimeMs: number; ctimeMs: number; ino: number }): string {
  return `${info.size}:${info.mtimeMs}:${info.ctimeMs}:${info.ino}`;
}

async function installDir(
  tool: PinnedTool,
  explicit: string | undefined,
  env: ResolveToolchainOptions['env'],
): Promise<string> {
  const dir = explicit ?? env?.[tool.dirEnv];
  if (dir === undefined || dir === '') {
    throw new GuardBuildError(
      `${tool.version}: ${tool.dirEnv} is not set. Run the build through mise (\`mise run guests:build\`, \`mise run ts:test\`), which sets it from \`mise where\`.`,
    );
  }
  if (!isAbsolute(dir)) {
    throw new GuardBuildError(`${tool.dirEnv} must be an absolute path, got "${dir}"`);
  }
  try {
    return await realpath(dir);
  } catch {
    throw new GuardBuildError(
      `${tool.version}: install directory "${dir}" (${tool.dirEnv}) does not exist; run \`mise install\``,
    );
  }
}

/** Checks every pinned file of `tool` under `dir`; returns real paths by manifest key. */
async function verifyTool(tool: PinnedTool, dir: string): Promise<Map<string, string>> {
  const platform = currentToolchainPlatform();
  const expected = platform === undefined ? undefined : tool.files[platform];
  if (expected === undefined) {
    throw new GuardBuildError(
      `${tool.version}: no pinned sha256 for platform ${process.platform}-${process.arch} in packages/guest-sdk/src/build/toolchain.ts`,
    );
  }
  const paths = new Map<string, string>();
  for (const [rel, sha256] of Object.entries(expected)) {
    const file = join(dir, rel);
    // oxlint-disable-next-line no-await-in-loop -- a handful of files, checked one by one
    const real = await realpath(file).catch(() => {
      throw new GuardBuildError(`${tool.version}: missing ${file}; run \`mise install\``);
    });
    const inside = relative(dir, real);
    if (inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
      throw new GuardBuildError(
        `${tool.version}: ${file} is a symlink out of its install directory`,
      );
    }
    // oxlint-disable-next-line no-await-in-loop -- see above
    const info = await stat(real);
    const key = statKey(info);
    let actual = hashed.get(real);
    if (actual?.key !== key) {
      // oxlint-disable-next-line no-await-in-loop -- see above
      actual = { key, sha256: await sha256File(real) };
      hashed.set(real, actual);
    }
    if (actual.sha256 !== sha256) {
      throw new GuardBuildError(
        `${tool.version}: sha256 mismatch for ${real}: got ${actual.sha256}, expected ${sha256} (packages/guest-sdk/src/build/toolchain.ts). Refusing to run an unpinned compiler.`,
      );
    }
    paths.set(rel, real);
  }
  return paths;
}

/**
 * Resolves the guest toolchain from explicit install directories and verifies every binary's
 * sha256 against the manifest. Never consults `PATH`.
 */
export async function resolveGuestToolchain(
  options: ResolveToolchainOptions = {},
): Promise<GuestToolchain> {
  const manifest = options.manifest ?? GUEST_TOOLCHAIN;
  const env = options.env ?? process.env;
  const extismDir = await installDir(manifest.extismJs, options.extismJsDir, env);
  const binaryenDir = await installDir(manifest.binaryen, options.binaryenDir, env);
  const extism = await verifyTool(manifest.extismJs, extismDir);
  const binaryen = await verifyTool(manifest.binaryen, binaryenDir);
  const extismJs = extism.get('extism-js');
  const wasmOpt = binaryen.get('bin/wasm-opt');
  if (extismJs === undefined || wasmOpt === undefined || !binaryen.has('bin/wasm-merge')) {
    throw new GuardBuildError(
      'the toolchain manifest must pin extism-js, bin/wasm-merge and bin/wasm-opt',
    );
  }
  return { extismJs, binaryenBin: join(binaryenDir, 'bin'), wasmOpt };
}
