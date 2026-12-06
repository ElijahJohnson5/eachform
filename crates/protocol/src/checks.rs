//! Semantic checks for the Phase 3 documents. Run only on schema-valid values; mirrored in
//! `packages/protocol/src/checks.ts`. Errors are plain messages; [`crate::check_semantics`] wraps
//! them as [`crate::Stage::Semantic`].

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use crate::canonical::digest_json;
use crate::documents::Document;
use crate::encoding::{base64_decode, base64url_decode};
use crate::semantic::check_semantics;
use crate::utc::{UnixSeconds, parse_utc_seconds};

/// Largest decoded source file.
pub const MAX_SOURCE_FILE_BYTES: usize = 256 * 1024;
/// Largest decoded source bundle (all files).
pub const MAX_SOURCE_BUNDLE_BYTES: usize = 1024 * 1024;
/// Most path segments of a source or artifact file.
pub const MAX_PATH_SEGMENTS: usize = 4;
/// The source file of a compiled bundle: the manifest template.
pub const SOURCE_MANIFEST_PATH: &str = "feature.json";
/// The built manifest of a declarative source bundle (ADR-0017): a `feature-manifest` with
/// digest-pinned files and no logic, passed through by the build worker instead of a template.
pub const BUILT_MANIFEST_PATH: &str = "manifest.json";

pub(crate) type Check = Result<(), String>;

pub(crate) fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

pub(crate) fn array_of<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value
        .get(key)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn object_of<'a>(value: &'a Value, key: &str) -> Option<&'a Map<String, Value>> {
    value.get(key).and_then(Value::as_object)
}

/// A number member as a double, so `1` and `1.0` compare equal as in ECMAScript.
pub(crate) fn number_of(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

/// Parses a schema-valid `utcSeconds` member; the date must exist.
pub(crate) fn time_of(value: &Value, key: &str) -> Result<UnixSeconds, String> {
    let text = str_of(value, key);
    parse_utc_seconds(text).ok_or_else(|| format!("{key} `{text}` is not a valid UTC time"))
}

/// `issuedAt` and `notAfter` are real instants and the lease ends after it starts.
fn check_lease(document: &Value) -> Check {
    if time_of(document, "notAfter")? <= time_of(document, "issuedAt")? {
        return Err("notAfter is not later than issuedAt".to_owned());
    }
    Ok(())
}

/// Strings that must be sorted (code point order; protocol names are ASCII) and unique.
pub(crate) fn check_sorted_unique(items: &[Value], at: &str) -> Check {
    let strings: Vec<&str> = items
        .iter()
        .map(|item| item.as_str().unwrap_or(""))
        .collect();
    if strings.windows(2).any(|pair| pair[0] >= pair[1]) {
        return Err(format!("{at} is not sorted and unique"));
    }
    Ok(())
}

/// Checks a set of relative file paths: at most [`MAX_PATH_SEGMENTS`] segments, no two equal
/// after ASCII lower-casing (they would collide on a case-insensitive file system), and no path
/// that is also a directory of another path (`a.json` and `a.json/b.ts`).
pub(crate) fn check_paths<'a>(paths: impl Iterator<Item = &'a String>) -> Check {
    let mut folded = BTreeSet::new();
    let mut files = BTreeSet::new();
    let mut directories = BTreeSet::new();
    for path in paths {
        if path.split('/').count() > MAX_PATH_SEGMENTS {
            return Err(format!(
                "path `{path}` has more than {MAX_PATH_SEGMENTS} segments"
            ));
        }
        let lower = path.to_ascii_lowercase();
        if !folded.insert(lower.clone()) {
            return Err(format!("path `{path}` differs from another only in case"));
        }
        let segments: Vec<&str> = lower.split('/').collect();
        for end in 1..segments.len() {
            directories.insert(segments[..end].join("/"));
        }
        files.insert(lower);
    }
    match files.intersection(&directories).next() {
        Some(path) => Err(format!("`{path}` is both a file and a directory")),
        None => Ok(()),
    }
}

/// Checks a schema-valid `source-bundle`.
pub(crate) fn check_source_bundle(bundle: &Value) -> Check {
    let Some(files) = object_of(bundle, "files") else {
        return Err("missing object `files`".to_owned());
    };
    check_paths(files.keys())?;
    match (
        files.contains_key(SOURCE_MANIFEST_PATH),
        files.contains_key(BUILT_MANIFEST_PATH),
    ) {
        (true, false) | (false, true) => {}
        (false, false) => {
            return Err(format!(
                "the bundle has no `{SOURCE_MANIFEST_PATH}` (or, for a declarative bundle, `{BUILT_MANIFEST_PATH}`)"
            ));
        }
        (true, true) => {
            return Err(format!(
                "the bundle has both `{SOURCE_MANIFEST_PATH}` and `{BUILT_MANIFEST_PATH}`"
            ));
        }
    }
    let mut total = 0_usize;
    for (path, text) in files {
        let bytes = base64_decode(text.as_str().unwrap_or(""))
            .ok_or_else(|| format!("files.{path} is not canonical padded base64"))?;
        if bytes.len() > MAX_SOURCE_FILE_BYTES {
            return Err(format!(
                "files.{path} is larger than {MAX_SOURCE_FILE_BYTES} bytes"
            ));
        }
        if std::str::from_utf8(&bytes).is_err() {
            return Err(format!("files.{path} is not UTF-8 text"));
        }
        total += bytes.len();
    }
    if total > MAX_SOURCE_BUNDLE_BYTES {
        return Err(format!(
            "the files are larger than {MAX_SOURCE_BUNDLE_BYTES} bytes in total"
        ));
    }
    Ok(())
}

/// Checks a schema-valid `artifact-descriptor`.
pub(crate) fn check_artifact_descriptor(descriptor: &Value) -> Check {
    let Some(files) = object_of(descriptor, "files") else {
        return Err("missing object `files`".to_owned());
    };
    check_paths(files.keys())?;
    let manifest = descriptor.get("manifest").unwrap_or(&Value::Null);
    let path = str_of(manifest, "path");
    let Some(file) = files.get(path) else {
        return Err(format!("manifest.path `{path}` is not in files"));
    };
    if str_of(file, "digest") != str_of(manifest, "digest")
        || number_of(file, "size") != number_of(manifest, "size")
    {
        return Err(format!(
            "manifest does not match files.{path} (digest and size)"
        ));
    }
    Ok(())
}

/// Checks a schema-valid `build-report`: a succeeded build has no failed stage, no failed test
/// and no error diagnostic.
pub(crate) fn check_build_report(report: &Value) -> Check {
    if str_of(report, "outcome") != "succeeded" {
        return Ok(());
    }
    if array_of(report, "stages")
        .iter()
        .any(|stage| str_of(stage, "outcome") == "failed")
    {
        return Err("a succeeded build has a failed stage".to_owned());
    }
    if array_of(report, "tests")
        .iter()
        .any(|test| str_of(test, "outcome") == "failed")
    {
        return Err("a succeeded build has a failed test".to_owned());
    }
    if array_of(report, "diagnostics")
        .iter()
        .any(|diagnostic| str_of(diagnostic, "severity") == "error")
    {
        return Err("a succeeded build has an error diagnostic".to_owned());
    }
    Ok(())
}

/// Checks a schema-valid `installation-snapshot`.
pub(crate) fn check_installation_snapshot(snapshot: &Value) -> Check {
    check_lease(snapshot)?;
    let installations = array_of(snapshot, "installations");
    let keys: Vec<(&str, &str)> = installations
        .iter()
        .map(|item| (str_of(item, "tenant"), str_of(item, "feature")))
        .collect();
    if let Some(index) = keys.windows(2).position(|pair| pair[0] >= pair[1]) {
        let (tenant, feature) = keys[index + 1];
        return Err(format!(
            "installations[{}] ({tenant}, {feature}) is out of order or repeated",
            index + 1
        ));
    }
    let mut referenced = BTreeSet::new();
    for (index, installation) in installations.iter().enumerate() {
        check_sorted_unique(
            array_of(installation, "grants"),
            &format!("installations[{index}].grants"),
        )?;
        let collections = array_of(installation, "collections");
        check_sorted_unique(collections, &format!("installations[{index}].collections"))?;
        for (collection, operations) in object_of(installation, "collectionOperations")
            .into_iter()
            .flatten()
        {
            if !collections
                .iter()
                .any(|name| name.as_str() == Some(collection))
            {
                return Err(format!(
                    "installations[{index}].collectionOperations.{collection} is not a granted collection"
                ));
            }
            check_sorted_unique(
                operations.as_array().map_or(&[], Vec::as_slice),
                &format!("installations[{index}].collectionOperations.{collection}"),
            )?;
        }
        referenced.insert(str_of(installation, "artifact"));
    }
    let artifacts = array_of(snapshot, "artifacts");
    check_sorted_unique(artifacts, "artifacts")?;
    let listed: BTreeSet<&str> = artifacts
        .iter()
        .map(|item| item.as_str().unwrap_or(""))
        .collect();
    if listed != referenced {
        return Err("artifacts is not exactly the set the installations reference".to_owned());
    }
    Ok(())
}

/// Checks a schema-valid `installation-index`.
pub(crate) fn check_installation_index(index: &Value) -> Check {
    check_lease(index)?;
    for (tenant, entry) in object_of(index, "tenants").into_iter().flatten() {
        check_sorted_unique(array_of(entry, "hooks"), &format!("tenants.{tenant}.hooks"))?;
        check_sorted_unique(array_of(entry, "slots"), &format!("tenants.{tenant}.slots"))?;
    }
    Ok(())
}

/// Checks a schema-valid `runtime-ack`.
pub(crate) fn check_runtime_ack(ack: &Value) -> Check {
    time_of(ack, "observedAt")?;
    let active = ack.get("activeGeneration").and_then(Value::as_f64);
    if active.is_some() != ack.get("activeSnapshot").is_some() {
        return Err("activeGeneration and activeSnapshot go together".to_owned());
    }
    match str_of(ack, "state") {
        "active" | "expired" if active.is_none() => {
            return Err("an active or expired runtime names its active generation".to_owned());
        }
        "unknown" if active.is_some() => {
            return Err("an unknown runtime has no active generation".to_owned());
        }
        _ => {}
    }
    if let Some(previous) = ack.get("previousGeneration").and_then(Value::as_f64)
        && !active.is_some_and(|active| previous < active)
    {
        return Err("previousGeneration needs a higher activeGeneration".to_owned());
    }
    Ok(())
}

/// Checks a schema-valid `runtime-health`: a `notAfter` is a real instant.
pub(crate) fn check_runtime_health(health: &Value) -> Check {
    if health.get("notAfter").is_some() {
        time_of(health, "notAfter")?;
    }
    Ok(())
}

/// Checks a schema-valid `signed-envelope`: a certificate exactly when the payload is not one.
pub(crate) fn check_signed_envelope(envelope: &Value) -> Check {
    let is_certificate = str_of(envelope, "payloadType") == "eachform/key-certificate";
    if is_certificate == envelope.get("certificate").is_some() {
        return Err(if is_certificate {
            "a key certificate envelope has no certificate".to_owned()
        } else {
            "the envelope needs its signing key's certificate".to_owned()
        });
    }
    Ok(())
}

/// Checks a schema-valid `key-certificate`.
pub(crate) fn check_key_certificate(certificate: &Value) -> Check {
    let (not_before, not_after) = (
        time_of(certificate, "notBefore")?,
        time_of(certificate, "notAfter")?,
    );
    if not_after <= not_before {
        return Err("notAfter is not later than notBefore".to_owned());
    }
    if not_after - not_before > crate::signature::MAX_CERTIFICATE_LIFETIME_SECONDS {
        return Err(format!(
            "the certificate is valid for more than {} days",
            crate::signature::MAX_CERTIFICATE_LIFETIME_DAYS
        ));
    }
    if str_of(certificate, "keyId") == str_of(certificate, "issuer") {
        return Err("a key cannot certify itself".to_owned());
    }
    Ok(())
}

/// Checks a schema-valid `trust-root`: key ids are unique.
pub(crate) fn check_trust_root(trust: &Value) -> Check {
    let mut seen = BTreeSet::new();
    for root in array_of(trust, "roots") {
        let key_id = str_of(root, "keyId");
        if !seen.insert(key_id) {
            return Err(format!("root `{key_id}` is listed twice"));
        }
    }
    Ok(())
}

/// Checks a schema-valid `signing-key`: the private key ends with the public key.
pub(crate) fn check_signing_key(file: &Value) -> Check {
    let private = base64url_decode(str_of(file, "privateKey"));
    let public = base64url_decode(str_of(file, "publicKey"));
    match (private, public) {
        (Some(private), Some(public)) if private.ends_with(&public) => Ok(()),
        _ => Err("publicKey is not the public part of privateKey".to_owned()),
    }
}

/// Checks a schema-valid `runtime-sync-response`: both envelopes are well formed and the index
/// belongs to the snapshot (object digest, generation, app, environment).
pub(crate) fn check_runtime_sync_response(response: &Value) -> Check {
    let snapshot = response.get("snapshot").unwrap_or(&Value::Null);
    let index = response.get("index").unwrap_or(&Value::Null);
    check_signed_envelope(snapshot).map_err(|err| format!("snapshot: {err}"))?;
    check_signed_envelope(index).map_err(|err| format!("index: {err}"))?;
    let (snapshot, index) = (
        snapshot.get("payload").unwrap_or(&Value::Null),
        index.get("payload").unwrap_or(&Value::Null),
    );
    let digest = digest_json(snapshot).map_err(|err| err.to_string())?;
    if str_of(index, "snapshot") != digest.as_str() {
        return Err("the index does not name the snapshot's object digest".to_owned());
    }
    for key in ["generation", "app", "environment"] {
        if index.get(key) != snapshot.get(key) {
            return Err(format!("the index and the snapshot differ in `{key}`"));
        }
    }
    Ok(())
}

/// Parses a schema-valid `utcInstant` (optional fraction) member to whole seconds; the date
/// must exist.
fn instant_of(value: &Value, key: &str) -> Result<UnixSeconds, String> {
    let text = str_of(value, key);
    let seconds = text
        .split_once('.')
        .map_or(text.to_owned(), |(whole, _)| format!("{whole}Z"));
    parse_utc_seconds(&seconds).ok_or_else(|| format!("{key} `{text}` is not a valid UTC time"))
}

/// Runs `document`'s semantic checks on an embedded member.
fn embedded(value: &Value, key: &str, document: Document) -> Check {
    match value.get(key) {
        Some(member) if !member.is_null() => {
            check_semantics(document, member).map_err(|err| format!("{key}: {}", err.message()))
        }
        _ => Ok(()),
    }
}

/// Checks a schema-valid `build-lease`.
pub(crate) fn check_build_lease(lease: &Value) -> Check {
    instant_of(lease, "leaseExpiresAt")?;
    let source = lease.get("source").unwrap_or(&Value::Null);
    if str_of(source, "feature") != str_of(lease, "feature") {
        return Err("source.feature is not the leased feature".to_owned());
    }
    embedded(lease, "source", Document::SourceBundle)?;
    embedded(lease, "contract", Document::ContractBundle)
}

/// Checks a schema-valid `build-heartbeat-response`.
pub(crate) fn check_build_heartbeat_response(response: &Value) -> Check {
    instant_of(response, "leaseExpiresAt").map(|_| ())
}

/// Checks a schema-valid `build-complete-request`.
pub(crate) fn check_build_complete_request(request: &Value) -> Check {
    let succeeded = str_of(request, "outcome") == "succeeded";
    let descriptor = request.get("descriptor");
    if succeeded != descriptor.is_some() {
        return Err("a descriptor is sent exactly with a succeeded outcome".to_owned());
    }
    embedded(request, "descriptor", Document::ArtifactDescriptor)?;
    if let Some(descriptor) = descriptor {
        let report = descriptor
            .get("build")
            .and_then(|build| build.get("report"));
        if report != request.get("report") {
            return Err("descriptor.build.report is not the completion's report".to_owned());
        }
    }
    Ok(())
}

/// Checks a schema-valid `build-status`.
pub(crate) fn check_build_status(status: &Value) -> Check {
    let has_artifact = status
        .get("artifactDigest")
        .is_some_and(|digest| !digest.is_null());
    if has_artifact && str_of(status, "state") != "succeeded" {
        return Err("only a succeeded build has an artifactDigest".to_owned());
    }
    embedded(status, "report", Document::BuildReport)
}

/// Checks a schema-valid `installation-state`.
pub(crate) fn check_installation_state(state: &Value) -> Check {
    let observed = state.get("observed").unwrap_or(&Value::Null);
    match observed.get("at") {
        Some(at) if !at.is_null() => instant_of(observed, "at").map(|_| ()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::encoding::base64_encode;

    fn bundle(files: &[(&str, usize)]) -> Value {
        let mut map = Map::new();
        map.insert("feature.json".to_owned(), json!(base64_encode(b"{}")));
        for (path, size) in files {
            map.insert((*path).to_owned(), json!(base64_encode(&vec![b'a'; *size])));
        }
        json!({"protocol": 1, "feature": "big", "files": map})
    }

    #[test]
    fn source_files_are_at_most_256_kib() {
        assert!(check_source_bundle(&bundle(&[("a.ts", MAX_SOURCE_FILE_BYTES)])).is_ok());
        assert!(check_source_bundle(&bundle(&[("a.ts", MAX_SOURCE_FILE_BYTES + 1)])).is_err());
    }

    #[test]
    fn source_bundles_are_at_most_1_mib() {
        let quarter = MAX_SOURCE_BUNDLE_BYTES / 4;
        let at = [
            ("a.ts", quarter),
            ("b.ts", quarter),
            ("c.ts", quarter),
            ("d.ts", quarter - 2),
        ];
        assert!(check_source_bundle(&bundle(&at)).is_ok());
        let over = [
            ("a.ts", quarter),
            ("b.ts", quarter),
            ("c.ts", quarter),
            ("d.ts", quarter - 1),
        ];
        assert!(check_source_bundle(&bundle(&over)).is_err());
    }

    #[test]
    fn paths_conflict_case_insensitively_and_as_directories() {
        let paths = |list: &[&str]| list.iter().map(|p| (*p).to_owned()).collect::<Vec<_>>();
        assert!(check_paths(paths(&["a/b.ts", "a/c.ts", "b.ts"]).iter()).is_ok());
        assert!(check_paths(paths(&["A/b.ts", "a/B.ts"]).iter()).is_err());
        assert!(check_paths(paths(&["a.json/b.ts", "A.JSON"]).iter()).is_err());
        assert!(check_paths(paths(&["a/b/c/d.ts"]).iter()).is_ok());
        assert!(check_paths(paths(&["a/b/c/d/e.ts"]).iter()).is_err());
    }
}
