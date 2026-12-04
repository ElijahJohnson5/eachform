//! The `compile` stage: the guards bundled and compiled in a fresh build container, the
//! output collected and the compiler's messages turned into diagnostics.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::AtomicBool;

use eachform_protocol::{canonical_json, digest_bytes};
use eachform_runtime::installations::LoadedFeature;

use super::stages::verify;
use super::{Builder, Compiled, MANIFEST_FILE, Run, Validated};
use crate::diag::{self, Diagnostic, Severity};
use crate::sandbox::{
    Exit, Mounts, OutputDir, OutputLimits, RunOutput, RunSpec, SandboxError, collect_output,
};
use crate::source::{SourceBundle, write_tree};
use crate::template::FileDigests;

impl Builder {
    /// Compiles the guards in the container, then assembles and verifies the artifact.
    pub(super) fn compile(
        &self,
        source: &SourceBundle,
        validated: &Validated,
        cancel: Option<&AtomicBool>,
        run: &mut Run,
    ) -> Option<(BTreeMap<String, Vec<u8>>, LoadedFeature)> {
        let guards = validated.template.guards();
        let modules = if guards.is_empty() {
            BTreeMap::new()
        } else {
            let source_dir = match materialize(source) {
                Ok(dir) => dir,
                Err(error) => {
                    run.infrastructure(&error);
                    return None;
                }
            };
            let compile_once = || self.compile_in_container(source_dir.path(), validated, cancel);
            let (first, second) = if self.check_reproducibility {
                std::thread::scope(|scope| {
                    let rebuild = scope.spawn(compile_once);
                    let first = compile_once();
                    (first, rebuild.join().ok())
                })
            } else {
                (compile_once(), None)
            };
            let modules = match first {
                Ok(Ok(modules)) => modules,
                Ok(Err(diagnostics)) => {
                    run.diagnostics.extend(diagnostics);
                    return None;
                }
                Err(error) => {
                    run.infrastructure(&error);
                    return None;
                }
            };
            run.reproducible = second.map(|second| match second {
                Ok(Ok(again)) if again == modules => true,
                Ok(Ok(again)) => {
                    let differing: Vec<String> = modules
                        .iter()
                        .filter(|(path, bytes)| again.get(*path) != Some(*bytes))
                        .map(|(path, bytes)| {
                            let other = again.get(path).map_or_else(
                                || "missing".to_owned(),
                                |b| digest_bytes(b).as_str().to_owned(),
                            );
                            format!("{path}: {} vs {other}", digest_bytes(bytes).as_str())
                        })
                        .collect();
                    run.diagnostics.push(Diagnostic::new(
                        Severity::Info,
                        "compile.not_reproducible",
                        format!(
                            "a second build in a fresh container gave different modules ({})",
                            differing.join("; ")
                        ),
                    ));
                    false
                }
                Ok(Err(_)) | Err(_) => {
                    run.diagnostics.push(Diagnostic::new(
                        Severity::Info,
                        "compile.not_reproducible",
                        "the second build in a fresh container failed",
                    ));
                    false
                }
            });
            modules
        };

        // Assemble the artifact and verify it as the runtime will load it, guards included.
        let mut files = validated.json_files.clone();
        files.extend(modules);
        let digests: FileDigests = files
            .iter()
            .map(|(path, bytes)| (path.clone(), digest_bytes(bytes).as_str().to_owned()))
            .collect();
        let manifest = validated.template.manifest(&digests);
        let Ok(manifest) = canonical_json(&manifest) else {
            run.diagnostics.push(Diagnostic::error(
                "internal",
                "cannot serialize the manifest",
            ));
            return None;
        };
        files.insert(MANIFEST_FILE.to_owned(), manifest);
        match verify(
            &files,
            source.feature(),
            &validated.contract,
            Some(&self.engine),
        ) {
            Ok(feature) => Some((files, feature)),
            Err(diagnostic) => {
                run.diagnostics.push(diagnostic);
                None
            }
        }
    }

    /// One build: the bundle step, then the compile step, each in a fresh container. The modules
    /// by artifact path, or diagnostics.
    fn compile_in_container(
        &self,
        source_dir: &std::path::Path,
        validated: &Validated,
        cancel: Option<&AtomicBool>,
    ) -> Result<Compiled, SandboxError> {
        let guards = validated.template.guards();
        let stems: Vec<&str> = guards
            .values()
            .filter_map(|guard| guard.module.strip_prefix("hooks/")?.strip_suffix(".wasm"))
            .collect();

        // 1. Bundle (node + esbuild, through the SDK's `bundleGuard`): `/out/<stem>.js`.
        let bundles = OutputDir::new(&[])?;
        let sources: Vec<String> = guards
            .values()
            .map(|guard| format!("/src/{}", guard.source))
            .collect();
        let mut args = vec!["--input-type=module", "-e", BUNDLE_SCRIPT, "/out"];
        args.extend(sources.iter().map(String::as_str));
        let output = self.sandbox.run(&RunSpec {
            args: &args,
            mounts: Some(Mounts {
                source: source_dir,
                output: bundles.path(),
            }),
            cancel,
            ..RunSpec::default()
        })?;
        if let Some(diagnostics) = self.failure("bundle", &output)? {
            return Ok(Err(diagnostics));
        }
        let expected: BTreeSet<String> = stems.iter().map(|stem| format!("{stem}.js")).collect();
        let limits = OutputLimits {
            max_file_bytes: MAX_BUNDLE_BYTES,
            ..self.sandbox.config().output
        };
        let bundled = match collect_output(bundles.path(), &expected, limits) {
            Ok(bundled) => bundled,
            Err(diagnostics) => return Ok(Err(diagnostics)),
        };
        drop(bundles);

        // 2. Compile (extism-js with Wizer, then wasm-opt) with the clock frozen and randomness
        // fixed: `/out/<stem>.wasm`. Top-level guard code runs here.
        let inputs = tempfile::Builder::new()
            .prefix("p3b-bundles-")
            .tempdir()
            .map_err(|e| SandboxError::Io(format!("bundle directory: {e}")))?;
        let mut files = bundled;
        files.insert(INTERFACE_FILE.to_owned(), INTERFACE_DTS.as_bytes().to_vec());
        write_tree(inputs.path(), &files)
            .and_then(|()| make_readable(inputs.path()))
            .map_err(|e| SandboxError::Io(format!("bundle directory: {e}")))?;
        let modules = OutputDir::new(&[])?;
        let mut args = vec!["-c", COMPILE_SCRIPT, "compile"];
        args.extend(stems.iter().copied());
        let output = self.sandbox.run(&RunSpec {
            entrypoint: Some("/usr/bin/sh"),
            args: &args,
            env: &[("PATH", COMPILE_PATH)],
            mounts: Some(Mounts {
                source: inputs.path(),
                output: modules.path(),
            }),
            deterministic: true,
            cancel,
        })?;
        if let Some(diagnostics) = self.failure("compile", &output)? {
            return Ok(Err(diagnostics));
        }
        let expected: BTreeSet<String> = stems.iter().map(|stem| format!("{stem}.wasm")).collect();
        Ok(
            collect_output(modules.path(), &expected, self.sandbox.config().output).map(|built| {
                built
                    .into_iter()
                    .map(|(name, bytes)| (format!("hooks/{name}"), bytes))
                    .collect()
            }),
        )
    }

    /// Diagnostics for a failed container run (`None`: it succeeded). Docker failures and
    /// cancellation are errors of the build environment, not of the source.
    fn failure(
        &self,
        step: &str,
        output: &RunOutput,
    ) -> Result<Option<Vec<Diagnostic>>, SandboxError> {
        let limits = self.sandbox.config();
        let failure = match output.exit {
            Exit::Code(0) => return Ok(None),
            Exit::Docker(code) => {
                return Err(SandboxError::Docker(format!(
                    "docker run exited with {code}: {}",
                    diag::sanitize_message(&output.stderr)
                )));
            }
            Exit::Cancelled => return Err(SandboxError::Cancelled),
            Exit::TimedOut => Diagnostic::error(
                "compile.timeout",
                format!(
                    "the {step} step exceeded its {} s wall-clock limit and was killed",
                    limits.timeout.as_secs()
                ),
            ),
            Exit::Code(137) => Diagnostic::error(
                "compile.killed",
                format!(
                    "the {step} step was killed (memory limit {} MiB or another resource limit)",
                    limits.memory_bytes / (1024 * 1024)
                ),
            ),
            Exit::Code(code) => Diagnostic::error(
                "compile.failed",
                format!("the {step} step failed (exit code {code})"),
            ),
        };
        let mut diagnostics = vec![failure];
        diagnostics.extend(compiler_messages(&output.stderr));
        Ok(Some(diagnostics))
    }
}

/// Bundles each guard (`process.argv`: the output directory, then the sources) with the SDK's
/// `bundleGuard`, which confines imports to `@eachform/guest` and relative `.ts` files under the
/// source root and runs esbuild in its own limited subprocess.
const BUNDLE_SCRIPT: &str = r"
import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { bundleGuard } from '/opt/eachform/guest-sdk/src/build/build-guard.ts';
const [out, ...sources] = process.argv.slice(1);
for (const source of sources) {
  try {
    const code = await bundleGuard({ source, root: '/src' });
    await writeFile(`${out}/${basename(source, '.ts')}.js`, code, { flag: 'wx' });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}
`);
    process.exit(1);
  }
}
";

/// Compiles each bundle (`$@`: the stems) exactly as the SDK's `buildGuard` does
/// (packages/guest-sdk/src/build/build-guard.ts): extism-js with the one-export interface and
/// `--skip-opt`, then wasm-opt with the flags extism-js 1.7.0 itself passes (`WASM_OPT_FLAGS`).
const COMPILE_SCRIPT: &str = r#"set -eu
for stem in "$@"; do
  extism-js "/src/$stem.js" -i /src/interface.d.ts -o "/tmp/$stem.merged.wasm" --skip-opt
  wasm-opt --enable-reference-types --enable-bulk-memory --strip -O3 "/tmp/$stem.merged.wasm" -o "/out/$stem.wasm"
done
"#;

/// `PATH` of the compile step: extism-js runs `wasm-merge` by name.
const COMPILE_PATH: &str = "/opt/eachform/extism-js:/opt/eachform/binaryen/bin:/usr/bin";
/// The Extism JS interface file: one export, no host functions (`INTERFACE_DTS` in the SDK).
const INTERFACE_DTS: &str = "declare module \"main\" {\n  export function evaluate(): I32;\n}\n";
/// Its name next to the bundles.
const INTERFACE_FILE: &str = "interface.d.ts";
/// Largest bundle collected from the bundle step.
const MAX_BUNDLE_BYTES: u64 = 4 * 1024 * 1024;

/// Makes the compile inputs readable by the build user (`write_tree` creates `0644`/`0755`).
fn make_readable(dir: &std::path::Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

/// The source, written out for the read-only `/src` mount.
fn materialize(source: &SourceBundle) -> Result<tempfile::TempDir, SandboxError> {
    let dir = tempfile::Builder::new()
        .prefix("p3b-src-")
        .tempdir()
        .map_err(|e| SandboxError::Io(format!("source directory: {e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755))
            .map_err(|e| SandboxError::Io(format!("source directory: {e}")))?;
    }
    source
        .write_to(dir.path())
        .map_err(|e| SandboxError::Io(format!("source directory: {e}")))?;
    Ok(dir)
}

/// Diagnostics from the build CLI's stderr: one per non-empty line (at most 20), with the file
/// and line when a line starts with `<file>.ts:<line>:<column>: `.
fn compiler_messages(stderr: &str) -> Vec<Diagnostic> {
    stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(20)
        .map(|line| {
            let clean = diag::sanitize_message(line);
            // The bundler names feature modules by namespace: `eachform-feature:hooks/a.ts:3:7: …`.
            let clean = clean
                .strip_prefix("eachform-feature:")
                .map_or(clean.clone(), str::to_owned);
            let mut parts = clean.splitn(4, ':');
            let (file, line_no, column, rest) =
                (parts.next(), parts.next(), parts.next(), parts.next());
            match (
                file,
                line_no.and_then(|l| l.parse::<u32>().ok()),
                column,
                rest,
            ) {
                (Some(file), Some(line_no), Some(column), Some(rest))
                    if file.ends_with(".ts") && column.parse::<u32>().is_ok() =>
                {
                    Diagnostic::error("compile.rejected", rest.trim())
                        .in_file(file)
                        .at_line(line_no)
                }
                _ => Diagnostic::new(Severity::Error, "compile.output", clean),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiler_lines_become_located_diagnostics() {
        let stderr = "guard /src/hooks/a.ts was rejected by the bundler:\n  hooks/a.ts:3:7: package import \"lodash\" is not allowed\n  eachform-feature:hooks/b.ts:9:1: x\n";
        let diagnostics = compiler_messages(stderr);
        assert_eq!(diagnostics.len(), 3);
        assert_eq!(diagnostics[2].file.as_deref(), Some("hooks/b.ts"));
        assert_eq!(diagnostics[2].line, Some(9));
        assert_eq!(
            diagnostics[0].message,
            "guard hooks/a.ts was rejected by the bundler:"
        );
        assert_eq!(diagnostics[1].file.as_deref(), Some("hooks/a.ts"));
        assert_eq!(diagnostics[1].line, Some(3));
        assert_eq!(diagnostics[1].code, "compile.rejected");
    }
}
