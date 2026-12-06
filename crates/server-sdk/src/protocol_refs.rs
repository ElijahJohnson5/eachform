//! Bundling of protocol schema references, as the TS SDK's `protocol-refs.ts` does. A contract
//! bundle embeds self-contained host schemas (the runtime resolves no remote `$ref`), but the
//! protocol's own schemas reference each other (`common.schema.json#/$defs/opaqueId`). A host may
//! register a protocol schema as it is ([`protocol_schema`]) or `$ref` protocol definitions from
//! its own schemas: every referenced protocol definition is copied, unchanged, into the schema's
//! `$defs` and the reference points at the copy. Any other non-local reference is refused.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use eachform_protocol::{Document, SCHEMA_BASE_URI, embedded_schema, embedded_schema_files};
use serde_json::{Map, Value};

/// Every embedded protocol schema by `$id`, in the protocol's number model.
fn protocol_schemas() -> &'static BTreeMap<String, Map<String, Value>> {
    static SCHEMAS: OnceLock<BTreeMap<String, Map<String, Value>>> = OnceLock::new();
    SCHEMAS.get_or_init(|| {
        let mut schemas = BTreeMap::new();
        for path in embedded_schema_files() {
            let parsed = embedded_schema(path)
                .and_then(|text| eachform_protocol::parse_strict(text.as_bytes()).ok());
            if let Some(Value::Object(schema)) = parsed {
                schemas.insert(format!("{SCHEMA_BASE_URI}{path}"), schema);
            }
        }
        schemas
    })
}

/// A protocol schema by document name (e.g. `job.beforeComplete@1.0.0.input`), to register as it
/// is: the SDK bundles its protocol references. `None` for an unknown name.
#[must_use]
pub fn protocol_schema(name: &str) -> Option<Value> {
    let document = Document::from_name(name)?;
    protocol_schemas()
        .get(&document.schema_id())
        .map(|schema| Value::Object(schema.clone()))
}

/// `$defs` names the bundler creates or accepts in a reference: plain and pointer-safe.
fn is_def_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'@' | b'-'))
}

/// The `$defs` name of a whole protocol document: its path without `.schema.json`.
fn document_def_name(id: &str) -> String {
    let path = id.strip_prefix(SCHEMA_BASE_URI).unwrap_or(id);
    path.strip_suffix(".schema.json")
        .unwrap_or(path)
        .replace('/', ".")
}

/// A protocol schema, or one of its `$defs`.
struct Target {
    document: String,
    def: Option<String>,
}

/// Percent-decodes a URI fragment; `None` if it is malformed.
fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while let Some(&byte) = bytes.get(index) {
        if byte == b'%' {
            let hex = text.get(index + 1..index + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            out.push(byte);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Resolves `reference` against `base` (a protocol schema id) as a URL would, for the forms
/// protocol schemas and hosts use: absolute `https://` URLs and relative paths with `./`/`../`.
fn resolve_url(reference: &str, base: Option<&str>) -> Option<String> {
    if reference.contains("://") {
        return Some(reference.to_owned());
    }
    let base = base?;
    let (base_doc, _) = base.split_once('#').unwrap_or((base, ""));
    if reference.is_empty() || reference.starts_with('#') {
        return Some(format!("{base_doc}{reference}"));
    }
    let scheme_end = base_doc.find("://")? + 3;
    let origin_end = base_doc[scheme_end..]
        .find('/')
        .map_or(base_doc.len(), |at| scheme_end + at);
    let origin = &base_doc[..origin_end];
    let mut segments: Vec<&str> = if reference.starts_with('/') {
        Vec::new()
    } else {
        let path = &base_doc[origin_end..];
        let dir = &path[..path.rfind('/').map_or(0, |at| at + 1)];
        dir.split('/').filter(|s| !s.is_empty()).collect()
    };
    let (path, rest) = reference
        .find(['#', '?'])
        .map_or((reference, ""), |at| reference.split_at(at));
    let parts: Vec<&str> = path.split('/').collect();
    let last = parts.len().saturating_sub(1);
    for (index, part) in parts.into_iter().enumerate() {
        match part {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            name => segments.push(name),
        }
        if index == last && (part == "." || part == "..") {
            segments.push("");
        }
    }
    Some(format!("{origin}/{}{rest}", segments.join("/")))
}

fn parse_target(reference: &str, base: Option<&str>, path: &str) -> Result<Target, String> {
    let shown: String = serde_json::to_string(reference)
        .unwrap_or_default()
        .chars()
        .take(120)
        .collect();
    let refused = || {
        format!(
            "{path}: {shown}: only local references (#...) and references to protocol schemas are allowed"
        )
    };
    let url = resolve_url(reference, base).ok_or_else(refused)?;
    let (document, fragment) = url.split_once('#').unwrap_or((url.as_str(), ""));
    if document.contains('?') || !protocol_schemas().contains_key(document) {
        return Err(refused());
    }
    let fragment = percent_decode(fragment).ok_or_else(refused)?;
    if fragment.is_empty() {
        return Ok(Target {
            document: document.to_owned(),
            def: None,
        });
    }
    match fragment.strip_prefix("/$defs/") {
        Some(name) if is_def_name(name) => Ok(Target {
            document: document.to_owned(),
            def: Some(name.to_owned()),
        }),
        _ => Err(format!(
            "{path}: only #/$defs/<name> fragments of protocol schemas are supported"
        )),
    }
}

/// The bundling of one host schema.
struct Bundler<'a> {
    root_base: Option<String>,
    own_defs: &'a Map<String, Value>,
    /// Name → (source, bundled value), in first-use order.
    bundled: Vec<(String, String, Value)>,
}

impl Bundler<'_> {
    /// The local name `target` is bundled under, copying it on first use.
    fn bundle(&mut self, target: &Target, path: &str) -> Result<String, String> {
        if Some(&target.document) == self.root_base.as_ref()
            && let Some(def) = &target.def
        {
            if !self.own_defs.contains_key(def) {
                return Err(format!("{path}: unknown definition {def}"));
            }
            return Ok(def.clone());
        }
        let source = format!(
            "{}#{}",
            target.document,
            target.def.as_deref().unwrap_or("")
        );
        let name = target
            .def
            .clone()
            .unwrap_or_else(|| document_def_name(&target.document));
        if let Some((_, existing, _)) = self.bundled.iter().find(|(n, _, _)| *n == name) {
            if *existing != source {
                return Err(format!(
                    "{path}: two protocol definitions are both named {name}"
                ));
            }
            return Ok(name);
        }
        if self.own_defs.contains_key(&name) {
            return Err(format!(
                "{path}: protocol definition {name} collides with the schema's own $defs/{name}"
            ));
        }
        let document = protocol_schemas().get(&target.document);
        let value = match (&target.def, document) {
            (None, Some(document)) => {
                if document.get("$defs").is_some_and(|defs| !defs.is_object()) {
                    return Err(source);
                }
                let mut body = document.clone();
                body.remove("$id");
                body.remove("$schema");
                body.remove("$defs");
                Some(Value::Object(body))
            }
            (Some(def), Some(document)) => document
                .get("$defs")
                .and_then(Value::as_object)
                .and_then(|defs| defs.get(def))
                .cloned(),
            (_, None) => None,
        };
        let Some(value) = value else {
            return Err(format!("{path}: unknown protocol definition {source}"));
        };
        // Recorded before rewriting, so a cycle ends here.
        self.bundled
            .push((name.clone(), source.clone(), Value::Null));
        let rewritten = self.rewrite(&value, Some(&target.document), false, &source)?;
        if let Some(entry) = self.bundled.iter_mut().find(|(n, _, _)| *n == name) {
            entry.2 = rewritten;
        }
        Ok(name)
    }

    /// Rewrites references in `value`: in the host schema (`in_root`) local references stay
    /// local; in protocol document `base`, local references are bundled like remote ones.
    fn rewrite(
        &mut self,
        value: &Value,
        base: Option<&str>,
        in_root: bool,
        path: &str,
    ) -> Result<Value, String> {
        match value {
            Value::Array(items) => items
                .iter()
                .enumerate()
                .map(|(i, item)| self.rewrite(item, base, in_root, &format!("{path}/{i}")))
                .collect::<Result<Vec<_>, _>>()
                .map(Value::Array),
            Value::Object(members) => {
                let mut out = Map::new();
                for (key, member) in members {
                    let member_path = format!("{path}/{key}");
                    if let (true, Some(reference)) = (key == "$dynamicRef", member.as_str())
                        && !reference.starts_with('#')
                    {
                        return Err(format!(
                            "{member_path}: only local references (#...) are allowed"
                        ));
                    }
                    if let (true, Some(reference)) = (key == "$ref", member.as_str()) {
                        let rewritten = if reference.starts_with('#') && in_root {
                            reference.to_owned()
                        } else {
                            let target = parse_target(reference, base, &member_path)?;
                            format!("#/$defs/{}", self.bundle(&target, &member_path)?)
                        };
                        out.insert(key.clone(), Value::String(rewritten));
                        continue;
                    }
                    out.insert(
                        key.clone(),
                        self.rewrite(member, base, in_root, &member_path)?,
                    );
                }
                Ok(Value::Object(out))
            }
            other => Ok(other.clone()),
        }
    }
}

/// `schema` with every protocol reference bundled. A root `$id` naming a protocol schema is
/// dropped, since the bundled copy is no longer that document.
///
/// # Errors
///
/// Any other non-local reference, an unknown protocol definition, or a bundled definition whose
/// name collides with one of the schema's own `$defs`.
pub(crate) fn bundle_protocol_references(
    schema: &Map<String, Value>,
) -> Result<Map<String, Value>, String> {
    let root_base = schema
        .get("$id")
        .and_then(Value::as_str)
        .filter(|id| protocol_schemas().contains_key(*id))
        .map(str::to_owned);
    let empty = Map::new();
    let own_defs = match schema.get("$defs") {
        None => &empty,
        Some(Value::Object(defs)) => defs,
        Some(_) => return Err("/$defs: must be an object".to_owned()),
    };
    let mut rest = schema.clone();
    rest.remove("$defs");
    if root_base.is_some() {
        rest.remove("$id");
    }
    let mut bundler = Bundler {
        root_base: root_base.clone(),
        own_defs,
        bundled: Vec::new(),
    };
    let base = root_base.as_deref();
    let result = bundler.rewrite(&Value::Object(rest), base, true, "")?;
    let own = bundler.rewrite(&Value::Object(own_defs.clone()), base, true, "/$defs")?;
    let (Value::Object(mut result), Value::Object(mut defs)) = (result, own) else {
        return Err("not an object".to_owned());
    };
    if bundler.bundled.is_empty() && !schema.contains_key("$defs") {
        return Ok(result);
    }
    for (name, _, value) in bundler.bundled {
        defs.insert(name, value);
    }
    result.insert("$defs".to_owned(), Value::Object(defs));
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn bundle(value: Value) -> Result<Value, String> {
        let Value::Object(schema) = value else {
            return Err("not an object".to_owned());
        };
        bundle_protocol_references(&schema).map(Value::Object)
    }

    #[test]
    fn copies_a_protocol_definition() {
        let out = bundle(json!({"properties": {"id": {
            "$ref": "https://eachform.invalid/protocol/v1/common.schema.json#/$defs/opaqueId"
        }}}));
        let out = out.unwrap_or_default();
        assert_eq!(out["properties"]["id"]["$ref"], "#/$defs/opaqueId");
        assert_eq!(out["$defs"]["opaqueId"]["title"], "OpaqueId");
    }

    #[test]
    fn refuses_remote_references() {
        assert!(bundle(json!({"$ref": "https://example.com/x.json"})).is_err());
        assert!(bundle(json!({"$ref": "other.json"})).is_err());
        assert_eq!(bundle(json!({"$ref": "#/x"})), Ok(json!({"$ref": "#/x"})));
    }

    #[test]
    fn bundles_a_whole_protocol_document() {
        let schema = protocol_schema("job.beforeComplete@1.0.0.input").unwrap_or_default();
        let out = bundle(schema).unwrap_or_default();
        assert!(out.get("$id").is_none());
        assert!(out["$defs"]["opaqueId"].is_object());
        assert!(!out.to_string().contains("common.schema.json"));
    }

    #[test]
    fn resolves_relative_urls() {
        let base = Some("https://h/protocol/v1/reference/x.schema.json");
        assert_eq!(
            resolve_url("../common.schema.json#/a", base).as_deref(),
            Some("https://h/protocol/v1/common.schema.json#/a")
        );
        assert_eq!(resolve_url("common.schema.json", None), None);
    }
}
