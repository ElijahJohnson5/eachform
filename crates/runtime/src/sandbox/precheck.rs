//! Structural pre-check of an untrusted module, before anything compiles it (H1a, review F1).
//!
//! One linear pass with `wasmparser` (the same version Wasmtime uses) over the module's sections
//! and function bodies. It rejects shapes the guest toolchain never produces and that make
//! Cranelift's cost superlinear (many locals, deep control nesting, huge function bodies), and
//! module-wide counts that only inflate compile time and memory. It does not validate the module
//! (Wasmtime does that later) and it is not the durable bound: the budget probe
//! ([`super::CompileBudget`]) is. Its job is to turn the common pathological shapes into a cheap,
//! typed rejection without spawning anything.
//!
//! Defaults are measured against `extism-js` 1.7.0 QuickJS guests (`target/guests/*.wasm`,
//! ~2.4 MB); see `docs/phase0/sandbox.md` ("Compilation budget (H1a)").

use std::fmt;

use wasmparser::{Encoding, Operator, Parser, Payload, TypeRef};

use super::engine::VerifyError;
use super::imports::ALLOWED_IMPORTS;

/// Caps on a module's structure, checked before compiling. All counts are inclusive maxima.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ShapeLimits {
    /// Functions defined by the module (imports excluded).
    pub max_functions: u64,
    /// Bytes of one function body (locals + instructions).
    pub max_function_body_bytes: u64,
    /// Locals declared by one function (parameters excluded).
    pub max_locals_per_function: u64,
    /// Nesting depth of `block`/`loop`/`if`/`try_table` in one function (the body is depth 1).
    pub max_control_depth: u64,
    /// Size of the code section.
    pub max_code_bytes: u64,
    /// Bytes across all data segments.
    pub max_data_bytes: u64,
    /// Number of data segments.
    pub max_data_segments: u64,
    /// Items across all element segments.
    pub max_element_items: u64,
    /// Entries in the type section.
    pub max_types: u64,
    /// Globals defined by the module.
    pub max_globals: u64,
    /// Exports.
    pub max_exports: u64,
}

impl ShapeLimits {
    /// No limits; used to measure a module's shape.
    pub const UNLIMITED: Self = Self {
        max_functions: u64::MAX,
        max_function_body_bytes: u64::MAX,
        max_locals_per_function: u64::MAX,
        max_control_depth: u64::MAX,
        max_code_bytes: u64::MAX,
        max_data_bytes: u64::MAX,
        max_data_segments: u64::MAX,
        max_element_items: u64::MAX,
        max_types: u64::MAX,
        max_globals: u64::MAX,
        max_exports: u64::MAX,
    };
}

impl Default for ShapeLimits {
    /// About 3.5-12x what the `extism-js` 1.7.0 QuickJS guests use (measured maxima over
    /// `target/guests/*.wasm` in the comments). Guard source changes only the data segments.
    fn default() -> Self {
        Self {
            max_functions: 10_000,               // 1,617
            max_function_body_bytes: 512 * 1024, // 51,206
            max_locals_per_function: 1_000,      // 82
            max_control_depth: 1_024,            // 294
            max_code_bytes: 8 * 1024 * 1024,     // 1,132,487
            max_data_bytes: 16 * 1024 * 1024,    // 1,268,979
            max_data_segments: 100_000,          // 10,000
            max_element_items: 65_536,           // 942
            max_types: 4_096,                    // 118
            max_globals: 4_096,                  // 1
            max_exports: 1_024,                  // 15
        }
    }
}

/// Which [`ShapeLimits`] field a module exceeded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShapeLimit {
    /// [`ShapeLimits::max_functions`].
    Functions,
    /// [`ShapeLimits::max_function_body_bytes`].
    FunctionBodyBytes,
    /// [`ShapeLimits::max_locals_per_function`].
    LocalsPerFunction,
    /// [`ShapeLimits::max_control_depth`].
    ControlDepth,
    /// [`ShapeLimits::max_code_bytes`].
    CodeBytes,
    /// [`ShapeLimits::max_data_bytes`].
    DataBytes,
    /// [`ShapeLimits::max_data_segments`].
    DataSegments,
    /// [`ShapeLimits::max_element_items`].
    ElementItems,
    /// [`ShapeLimits::max_types`].
    Types,
    /// [`ShapeLimits::max_globals`].
    Globals,
    /// [`ShapeLimits::max_exports`].
    Exports,
}

impl fmt::Display for ShapeLimit {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Functions => "functions",
            Self::FunctionBodyBytes => "function body bytes",
            Self::LocalsPerFunction => "locals per function",
            Self::ControlDepth => "control nesting depth",
            Self::CodeBytes => "code section bytes",
            Self::DataBytes => "data segment bytes",
            Self::DataSegments => "data segments",
            Self::ElementItems => "element segment items",
            Self::Types => "types",
            Self::Globals => "globals",
            Self::Exports => "exports",
        })
    }
}

/// A module exceeded one of the [`ShapeLimits`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("module has {actual} {limit} (or more), limit is {max}")]
pub struct ShapeError {
    /// The limit that was exceeded.
    pub limit: ShapeLimit,
    /// The value found (counting stops at the first value over the limit).
    pub actual: u64,
    /// The configured maximum.
    pub max: u64,
}

/// What the pre-check measured (maxima are per function).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ModuleShape {
    /// Functions defined by the module.
    pub functions: u64,
    /// Largest function body, in bytes.
    pub max_function_body_bytes: u64,
    /// Most locals in one function.
    pub max_locals_per_function: u64,
    /// Deepest control nesting in one function.
    pub max_control_depth: u64,
    /// Size of the code section.
    pub code_bytes: u64,
    /// Bytes across data segments.
    pub data_bytes: u64,
    /// Data segments.
    pub data_segments: u64,
    /// Items across element segments.
    pub element_items: u64,
    /// Type section entries.
    pub types: u64,
    /// Defined globals.
    pub globals: u64,
    /// Exports.
    pub exports: u64,
}

/// Measures a module's shape without limits (for calibrating [`ShapeLimits`]).
pub fn module_shape(wasm: &[u8]) -> Result<ModuleShape, VerifyError> {
    check_shape(wasm, &ShapeLimits::UNLIMITED)
}

/// Checks `wasm` against `limits` in one pass and returns what it measured.
///
/// - Malformed binaries are [`VerifyError::Compile`] (as Wasmtime would report them).
/// - Components are [`VerifyError::Compile`] (only core modules are guards).
/// - Imports outside [`ALLOWED_IMPORTS`], or that are not functions, are
///   [`VerifyError::ForbiddenImport`] (the post-compile check stays authoritative).
/// - A limit exceeded is [`VerifyError::Shape`], reported as soon as it is seen.
pub fn check_shape(wasm: &[u8], limits: &ShapeLimits) -> Result<ModuleShape, VerifyError> {
    let mut shape = ModuleShape::default();
    for payload in Parser::new(0).parse_all(wasm) {
        scan_payload(payload.map_err(malformed)?, limits, &mut shape)?;
    }
    Ok(shape)
}

#[allow(
    clippy::needless_pass_by_value,
    reason = "used as `map_err(malformed)`"
)]
fn malformed(error: wasmparser::BinaryReaderError) -> VerifyError {
    VerifyError::Compile(format!("malformed module: {error}"))
}

/// Records `value` into `slot` (keeping the maximum) and fails if it is over `max`.
fn bound(slot: &mut u64, value: u64, max: u64, limit: ShapeLimit) -> Result<(), VerifyError> {
    *slot = (*slot).max(value);
    if value > max {
        return Err(VerifyError::Shape(ShapeError {
            limit,
            actual: value,
            max,
        }));
    }
    Ok(())
}

fn scan_payload(
    payload: Payload<'_>,
    limits: &ShapeLimits,
    shape: &mut ModuleShape,
) -> Result<(), VerifyError> {
    use ShapeLimit as L;
    match payload {
        Payload::Version {
            encoding: Encoding::Component,
            ..
        } => {
            return Err(VerifyError::Compile(
                "components are not supported, expected a core module".into(),
            ));
        }
        Payload::TypeSection(reader) => {
            let n = u64::from(reader.count());
            bound(&mut shape.types, n, limits.max_types, L::Types)?;
        }
        Payload::ImportSection(reader) => {
            for import in reader.into_imports() {
                let import = import.map_err(malformed)?;
                let allowed = ALLOWED_IMPORTS.contains(&(import.module, import.name));
                if !allowed || !matches!(import.ty, TypeRef::Func(_)) {
                    return Err(VerifyError::ForbiddenImport {
                        module: import.module.to_owned(),
                        name: import.name.to_owned(),
                    });
                }
            }
        }
        Payload::FunctionSection(reader) => {
            let n = u64::from(reader.count());
            bound(&mut shape.functions, n, limits.max_functions, L::Functions)?;
        }
        Payload::GlobalSection(reader) => {
            let n = u64::from(reader.count());
            bound(&mut shape.globals, n, limits.max_globals, L::Globals)?;
        }
        Payload::ExportSection(reader) => {
            let n = u64::from(reader.count());
            bound(&mut shape.exports, n, limits.max_exports, L::Exports)?;
        }
        Payload::ElementSection(reader) => {
            for element in reader {
                let items = match element.map_err(malformed)?.items {
                    wasmparser::ElementItems::Functions(r) => r.count(),
                    wasmparser::ElementItems::Expressions(_, r) => r.count(),
                };
                let total = shape.element_items.saturating_add(u64::from(items));
                bound(
                    &mut shape.element_items,
                    total,
                    limits.max_element_items,
                    L::ElementItems,
                )?;
            }
        }
        Payload::DataSection(reader) => {
            let n = u64::from(reader.count());
            bound(
                &mut shape.data_segments,
                n,
                limits.max_data_segments,
                L::DataSegments,
            )?;
            for data in reader {
                let len = u64::try_from(data.map_err(malformed)?.data.len()).unwrap_or(u64::MAX);
                let total = shape.data_bytes.saturating_add(len);
                bound(
                    &mut shape.data_bytes,
                    total,
                    limits.max_data_bytes,
                    L::DataBytes,
                )?;
            }
        }
        Payload::CodeSectionStart { count, size, .. } => {
            bound(
                &mut shape.code_bytes,
                u64::from(size),
                limits.max_code_bytes,
                L::CodeBytes,
            )?;
            // The function section normally comes first; a code section without one is invalid
            // and fails validation later, but its count is still bounded here.
            let n = u64::from(count);
            bound(&mut shape.functions, n, limits.max_functions, L::Functions)?;
        }
        Payload::CodeSectionEntry(body) => scan_body(&body, limits, shape)?,
        _ => {}
    }
    Ok(())
}

fn scan_body(
    body: &wasmparser::FunctionBody<'_>,
    limits: &ShapeLimits,
    shape: &mut ModuleShape,
) -> Result<(), VerifyError> {
    use ShapeLimit as L;
    let range = body.range();
    bound(
        &mut shape.max_function_body_bytes,
        range.end.saturating_sub(range.start),
        limits.max_function_body_bytes,
        L::FunctionBodyBytes,
    )?;

    let mut locals = 0_u64;
    for group in body.get_locals_reader().map_err(malformed)? {
        let (count, _) = group.map_err(malformed)?;
        locals = locals.saturating_add(u64::from(count));
        bound(
            &mut shape.max_locals_per_function,
            locals,
            limits.max_locals_per_function,
            L::LocalsPerFunction,
        )?;
    }

    // The function body itself is the outermost frame.
    let mut depth = 1_u64;
    bound(
        &mut shape.max_control_depth,
        depth,
        limits.max_control_depth,
        L::ControlDepth,
    )?;
    let mut operators = body.get_operators_reader().map_err(malformed)?;
    while !operators.eof() {
        match operators.read().map_err(malformed)? {
            Operator::Block { .. }
            | Operator::Loop { .. }
            | Operator::If { .. }
            | Operator::Try { .. }
            | Operator::TryTable { .. } => {
                depth = depth.saturating_add(1);
                bound(
                    &mut shape.max_control_depth,
                    depth,
                    limits.max_control_depth,
                    L::ControlDepth,
                )?;
            }
            Operator::End => depth = depth.saturating_sub(1),
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn module(wat: &str) -> Vec<u8> {
        wat::parse_str(wat).expect("valid wat")
    }

    #[test]
    fn measures_a_small_module() {
        let wasm = module(
            r#"(module (type (func)) (memory (export "memory") 1) (global (mut i32) (i32.const 0))
                 (table 2 funcref) (elem (i32.const 0) $f $f)
                 (data (i32.const 0) "abcd") (data (i32.const 8) "ef")
                 (func $f (local i32 i64 i64)
                   (block (loop (if (i32.const 1) (then (block (nop))))))))"#,
        );
        let shape = module_shape(&wasm).expect("parses");
        assert_eq!(shape.functions, 1);
        assert_eq!(shape.max_locals_per_function, 3);
        assert_eq!(shape.max_control_depth, 5);
        assert_eq!(shape.data_bytes, 6);
        assert_eq!(shape.data_segments, 2);
        assert_eq!(shape.element_items, 2);
        assert_eq!(shape.globals, 1);
        assert_eq!(shape.exports, 1);
        assert!(shape.types >= 1);
        assert!(shape.code_bytes > 0 && shape.max_function_body_bytes > 0);
    }

    #[test]
    fn malformed_and_components_are_compile_errors() {
        for bytes in [&b"\0asm garbage"[..], b"", b"\0asm\x01\0\0\0\x0a\x05\x01"] {
            assert!(
                matches!(
                    check_shape(bytes, &ShapeLimits::default()),
                    Err(VerifyError::Compile(_))
                ),
                "{bytes:?}"
            );
        }
        // A component header (version 0x0d, layer 1).
        let component = b"\0asm\x0d\0\x01\0";
        assert!(matches!(
            check_shape(component, &ShapeLimits::default()),
            Err(VerifyError::Compile(_))
        ));
    }

    #[test]
    fn forbidden_imports_rejected_before_compiling() {
        let wasm = module(r#"(module (import "env" "system" (func (param i32))))"#);
        assert!(matches!(
            check_shape(&wasm, &ShapeLimits::default()),
            Err(VerifyError::ForbiddenImport { .. })
        ));
        let wasm = module(r#"(module (import "extism:host/env" "alloc" (memory 1)))"#);
        assert!(matches!(
            check_shape(&wasm, &ShapeLimits::default()),
            Err(VerifyError::ForbiddenImport { .. })
        ));
    }

    #[test]
    fn error_names_limit_and_values() {
        let wasm = module("(module (func (local i32 i32 i32)))");
        let limits = ShapeLimits {
            max_locals_per_function: 2,
            ..ShapeLimits::UNLIMITED
        };
        let error = check_shape(&wasm, &limits).unwrap_err();
        assert_eq!(
            error,
            VerifyError::Shape(ShapeError {
                limit: ShapeLimit::LocalsPerFunction,
                actual: 3,
                max: 2
            })
        );
        assert!(error.to_string().contains("locals per function"), "{error}");
    }
}
