//! Checks of a surface's records option and access classes (as `server-validation.ts` and
//! `writable-anchor.ts`).

use crate::error::ConfigError;
use crate::names::{is_collection, is_kebab, is_lower_camel, is_role};
use crate::options::{AccessClassOptions, SlotRecords, WritableAnchor};
use crate::registry::{RegisteredAccessClass, RegisteredRecords};

const RECORD_OPERATIONS: [&str; 5] = ["read", "list", "create", "update", "transition"];

fn fail<T>(message: String) -> Result<T, ConfigError> {
    Err(ConfigError::new(message))
}

fn distinct(items: &[String]) -> bool {
    items
        .iter()
        .enumerate()
        .all(|(i, item)| !items[..i].contains(item))
}

/// Checks access classes against the surface's context properties.
pub(crate) fn access_classes<H>(
    label: &str,
    classes: &[(String, AccessClassOptions<H>)],
    context_fields: &[String],
) -> Result<Vec<RegisteredAccessClass<H>>, ConfigError> {
    if classes.len() > 16 {
        return fail(format!("{label}: more than 16 access classes"));
    }
    let mut registered: Vec<RegisteredAccessClass<H>> = Vec::new();
    for (name, options) in classes {
        let at = format!("{label}: access class {name}");
        if !is_kebab(name) || name.len() > 64 {
            return fail(format!(
                "{at}: the name must be kebab-case (e.g. job-anchored)"
            ));
        }
        if registered.iter().any(|class| class.name == *name) {
            return fail(format!("{at}: listed twice"));
        }
        if options.description.is_empty() {
            return fail(format!("{at}: description is required"));
        }
        let entity = &options.anchor.entity;
        if !is_lower_camel(entity) || entity.len() > 64 {
            return fail(format!(
                "{at}: anchor.entity must be an entity name (e.g. job)"
            ));
        }
        if let Some(context) = &options.anchor.context
            && !context_fields.contains(context)
        {
            return fail(format!(
                "{at}: anchor.context {context} is not a property of the context schema"
            ));
        }
        let operations = &options.operations;
        if operations.is_empty()
            || !operations
                .iter()
                .all(|op| RECORD_OPERATIONS.contains(&op.as_str()))
            || !distinct(operations)
        {
            return fail(format!(
                "{at}: operations must list read, list, create, update and/or transition, each once"
            ));
        }
        let mut roles: Vec<(String, Vec<String>)> = Vec::new();
        for (operation, names) in &options.roles {
            if !operations.contains(operation)
                || roles.iter().any(|(seen, _)| seen == operation)
                || names.is_empty()
                || names.len() > 16
                || !names.iter().all(|role| is_role(role))
            {
                return fail(format!(
                    "{at}: roles must map its operations to non-empty lists of role names"
                ));
            }
            roles.push((operation.clone(), names.clone()));
        }
        let writable = match &options.writable {
            None => None,
            Some(writable) => Some(writable_anchor(&at, writable, operations)?),
        };
        registered.push(RegisteredAccessClass {
            name: name.clone(),
            description: options.description.clone(),
            entity: entity.clone(),
            context: options.anchor.context.clone(),
            operations: operations.clone(),
            roles,
            writable,
            authorize: options.authorize.clone(),
        });
    }
    Ok(registered)
}

fn writable_anchor(
    at: &str,
    writable: &WritableAnchor,
    operations: &[String],
) -> Result<WritableAnchor, ConfigError> {
    if !is_lower_camel(&writable.field) || writable.field.len() > 64 {
        return fail(format!(
            "{at}: writable.field must be a field name (e.g. status)"
        ));
    }
    let not = &writable.not;
    if not.is_empty()
        || not.len() > 8
        || !not
            .iter()
            .all(|value| (1..=64).contains(&value.chars().count()))
        || !distinct(not)
    {
        return fail(format!(
            "{at}: writable.not must list 1 to 8 distinct values"
        ));
    }
    if !(1..=500).contains(&writable.description.chars().count()) {
        return fail(format!("{at}: writable.description is required"));
    }
    if !operations.iter().any(|op| op == "create" || op == "update") {
        return fail(format!(
            "{at}: writable describes writes, but the class allows neither create nor update"
        ));
    }
    Ok(writable.clone())
}

/// Checks a records option: feature ids and collection names, each pair once.
pub(crate) fn slot_records<H>(
    label: &str,
    records: Option<&SlotRecords<H>>,
) -> Result<Option<RegisteredRecords<H>>, ConfigError> {
    let Some(records) = records else {
        return Ok(None);
    };
    let Some(allowlist) = &records.collections else {
        return Ok(Some(RegisteredRecords {
            collections: None,
            authorize: records.authorize.clone(),
        }));
    };
    let mut pairs: Vec<(String, String)> = Vec::new();
    for (feature, names) in allowlist {
        if !is_kebab(feature) || feature.len() > 64 {
            return fail(format!(
                "{label}: records.collections: {feature} is not a feature id"
            ));
        }
        for name in names {
            if !is_collection(name) {
                return fail(format!(
                    "{label}: records.collections.{feature} must be an array of collection names"
                ));
            }
            let pair = (feature.clone(), name.clone());
            if pairs.contains(&pair) {
                return fail(format!(
                    "{label}: records.collections.{feature} lists {name} twice"
                ));
            }
            pairs.push(pair);
        }
    }
    Ok(Some(RegisteredRecords {
        collections: Some(pairs),
        authorize: records.authorize.clone(),
    }))
}
