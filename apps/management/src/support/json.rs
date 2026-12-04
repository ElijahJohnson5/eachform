use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::support::errors::RegistryError;

/// Strictly parses a request body: bounded size, I-JSON (no duplicate members, no trailing
/// data, valid UTF-8), then a closed `deny_unknown_fields` type.
pub fn decode<T: DeserializeOwned>(bytes: &[u8], max_bytes: usize) -> laravel::Result<T> {
    from_value(parse(bytes, max_bytes)?)
}

pub fn parse(bytes: &[u8], max_bytes: usize) -> laravel::Result<Value> {
    if bytes.len() > max_bytes {
        return Err(RegistryError::TooLarge(format!("The body is limited to {max_bytes} bytes.")).into());
    }
    let mut value =
        eachform_protocol::parse_strict(bytes).map_err(|error| RegistryError::invalid(error.to_string()))?;
    eachform_protocol::normalize_integers(&mut value);
    Ok(value)
}

pub fn from_value<T: DeserializeOwned>(value: Value) -> laravel::Result<T> {
    serde_json::from_value(value).map_err(|error| RegistryError::invalid(format!("Invalid body: {error}")))
}

/// A protocol document through all four checks (limits, parse, schema, semantics).
pub fn protocol_document(doc: eachform_protocol::Document, bytes: &[u8]) -> laravel::Result<Value> {
    let mut value =
        eachform_protocol::parse_document(doc, bytes).map_err(|error| RegistryError::invalid(error.to_string()))?;
    eachform_protocol::normalize_integers(&mut value);
    Ok(value)
}

/// A protocol document decoded through all four checks into its canonical type. A body over
/// `max_bytes` (the route's cap) or over the document's own limit is 413; any other document
/// the protocol rejects is 422.
pub fn document<T: eachform_protocol::WireDocument>(bytes: &[u8], max_bytes: usize) -> laravel::Result<T> {
    if bytes.len() > max_bytes {
        return Err(RegistryError::TooLarge(format!("The body is limited to {max_bytes} bytes.")).into());
    }
    eachform_protocol::decode::<T>(bytes).map_err(|error| match error.stage() {
        eachform_protocol::Stage::Limits => RegistryError::TooLarge(error.to_string()).into(),
        _ => RegistryError::invalid(error.to_string()),
    })
}
