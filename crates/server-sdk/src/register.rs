//! Registration of resources, actions, hooks, components and slots: each is checked, compiled
//! and committed only if the whole contract bundle still validates (as in the TS SDK, so a
//! permission the server does not declare is refused at the registration that uses it).

use eachform_protocol::{Document, validate_value};

use crate::actions::{ActionRunner, MAX_ACTION_TIMEOUT_MS};
use crate::contract::build_bundle;
use crate::error::ConfigError;
use crate::names::{is_error_code, is_role};
use crate::options::{
    ActionOptions, CatalogOptions, ComponentOptions, HookOptions, ResourceOptions, SlotOptions,
};
use crate::register_access::{access_classes, slot_records};
use crate::registry::{
    RegisteredAction, RegisteredComponent, RegisteredHook, RegisteredMenu, RegisteredRegion,
    RegisteredResource, RegisteredSlot, Registry,
};
use crate::schema::{compile_schema, context_properties};

fn fail<T>(message: String) -> Result<T, ConfigError> {
    Err(ConfigError::new(message))
}

/// Validates the contract bundle with the newest registration applied.
pub(crate) fn validate_bundle<H>(registry: &Registry<H>, label: &str) -> Result<(), ConfigError> {
    validate_value(Document::ContractBundle, &build_bundle(registry))
        .map_err(|error| ConfigError::new(format!("{label}: {error}")))
}

/// Pushes `item` into the list `list` selects, keeps it if the bundle validates, else removes it.
pub(crate) fn commit<H, T>(
    registry: &mut Registry<H>,
    label: &str,
    item: T,
    list: fn(&mut Registry<H>) -> &mut Vec<T>,
) -> Result<(), ConfigError> {
    list(registry).push(item);
    if let Err(error) = validate_bundle(registry, label) {
        list(registry).pop();
        return Err(error);
    }
    Ok(())
}

/// Checks provider catalog metadata (as `checkCatalogOptions`).
pub(crate) fn check_catalog(
    label: &str,
    options: Option<&CatalogOptions>,
) -> Result<Option<CatalogOptions>, ConfigError> {
    let Some(options) = options else {
        return Ok(None);
    };
    let length = |text: &str| text.chars().count();
    if options
        .meaning
        .as_deref()
        .is_some_and(|meaning| !(1..=2000).contains(&length(meaning)))
    {
        return fail(format!(
            "{label}: catalog.meaning must be a string of 1 to 2000 characters"
        ));
    }
    if options.relationships.len() > 16 {
        return fail(format!(
            "{label}: catalog.relationships must be an array of at most 16 relationships"
        ));
    }
    if options
        .effect
        .as_deref()
        .is_some_and(|effect| !(1..=2000).contains(&length(effect)))
    {
        return fail(format!(
            "{label}: catalog.effect must be {{ description }} with a description of 1 to 2000 characters"
        ));
    }
    if let Some(roles) = &options.roles {
        let distinct = roles
            .iter()
            .enumerate()
            .all(|(i, role)| !roles[..i].contains(role));
        if roles.is_empty() || roles.len() > 16 || !distinct || !roles.iter().all(|r| is_role(r)) {
            return fail(format!(
                "{label}: catalog.roles must be 1 to 16 distinct role names"
            ));
        }
    }
    Ok(Some(options.clone()))
}

/// Checks the server's declared roles (as `checkDeclaredRoles`).
pub(crate) fn check_declared_roles(roles: &[(String, String)]) -> Result<(), ConfigError> {
    if roles.len() > 32 {
        return fail("EachformServer: at most 32 roles".to_owned());
    }
    for (index, (name, description)) in roles.iter().enumerate() {
        let size = description.chars().count();
        if !is_role(name) || !(1..=2000).contains(&size) {
            return fail(format!(
                "EachformServer: roles.{name} must be a role name with a description of 1 to 2000 characters"
            ));
        }
        if roles[..index].iter().any(|(other, _)| other == name) {
            return fail(format!("EachformServer: role {name} is declared twice"));
        }
    }
    Ok(())
}

fn assert_new(exists: bool, label: &str) -> Result<(), ConfigError> {
    if exists {
        return fail(format!("{label} is already registered"));
    }
    Ok(())
}

pub(crate) fn register_resource<H>(
    registry: &mut Registry<H>,
    name: &str,
    options: ResourceOptions<H>,
) -> Result<(), ConfigError> {
    let label = format!("resource {name}");
    assert_new(registry.resource(name).is_some(), &label)?;
    let record = RegisteredResource {
        name: name.to_owned(),
        version: options.version,
        description: options.description,
        input: compile_schema(&options.input, &format!("{label} input"))?,
        output: compile_schema(&options.output, &format!("{label} output"))?,
        permissions: options.permissions,
        catalog: check_catalog(&label, options.catalog.as_ref())?,
        handler: options.handler,
    };
    commit(registry, &label, record, |r| &mut r.resources)
}

pub(crate) fn register_action<H>(
    registry: &mut Registry<H>,
    name: &str,
    options: ActionOptions,
    runner: Option<ActionRunner<H>>,
) -> Result<(), ConfigError> {
    let label = format!("action {name}");
    assert_new(registry.action(name).is_some(), &label)?;
    if let Some(runner) = &runner
        && !(1..=MAX_ACTION_TIMEOUT_MS).contains(&runner.timeout_ms)
    {
        return fail(format!(
            "{label}: timeoutMs must be an integer from 1 to {MAX_ACTION_TIMEOUT_MS}"
        ));
    }
    let record = RegisteredAction {
        name: name.to_owned(),
        version: options.version,
        description: options.description,
        input: compile_schema(&options.input, &format!("{label} input"))?,
        output: compile_schema(&options.output, &format!("{label} output"))?,
        permissions: options.permissions,
        catalog: check_catalog(&label, options.catalog.as_ref())?,
        runner,
    };
    commit(registry, &label, record, |r| &mut r.actions)
}

pub(crate) fn register_hook<H>(
    registry: &mut Registry<H>,
    name: &str,
    options: HookOptions,
) -> Result<(), ConfigError> {
    let label = format!("hook {name}");
    assert_new(registry.hook(name).is_some(), &label)?;
    let input = compile_schema(&options.input, &format!("{label} input"))?;
    if !(1..=100).contains(&options.deadline_ms) {
        return fail(format!(
            "{label}: deadlineMs must be an integer from 1 to 100"
        ));
    }
    let denied = options
        .error_codes
        .denied
        .unwrap_or_else(|| "guard_denied".to_owned());
    let unavailable = options
        .error_codes
        .unavailable
        .unwrap_or_else(|| "guard_unavailable".to_owned());
    if !is_error_code(&denied) || !is_error_code(&unavailable) {
        return fail(format!(
            "{label}: errorCodes must match ^[a-z][a-z0-9_.]{{0,63}}$"
        ));
    }
    let record = RegisteredHook {
        name: name.to_owned(),
        version: options.version,
        description: options.description,
        input,
        deadline_ms: options.deadline_ms,
        denied_code: denied,
        unavailable_code: unavailable,
        catalog: check_catalog(&label, options.catalog.as_ref())?,
    };
    commit(registry, &label, record, |r| &mut r.hooks)
}

/// A component label: 1-64 characters, not blank.
pub(crate) fn component_label(
    label: &str,
    value: Option<&str>,
) -> Result<Option<String>, ConfigError> {
    match value {
        None => Ok(None),
        Some(text) if !text.trim().is_empty() && text.chars().count() <= 64 => {
            Ok(Some(text.to_owned()))
        }
        Some(_) => fail(format!("{label}: label must be 1-64 characters")),
    }
}

pub(crate) fn register_component<H>(
    registry: &mut Registry<H>,
    name: &str,
    options: &ComponentOptions,
) -> Result<(), ConfigError> {
    let label = format!("component {name}");
    assert_new(registry.component(name).is_some(), &label)?;
    let record = RegisteredComponent {
        name: name.to_owned(),
        version: options.version.clone(),
        description: options.description.clone(),
        label: component_label(&label, options.label.as_deref())?,
        props: compile_schema(&options.props, &format!("{label} props"))?,
        catalog: check_catalog(&label, options.catalog.as_ref())?,
    };
    commit(registry, &label, record, |r| &mut r.components)
}

/// Resource and action allowlists: each registered before the surface, each listed once, and
/// (unless `surface_permissions` is `None`) its permissions among the surface's.
pub(crate) fn allowlist(
    label: &str,
    kind: &str,
    names: &[String],
    registered: &dyn Fn(&str) -> Option<Vec<String>>,
    surface_permissions: Option<&[String]>,
) -> Result<Vec<String>, ConfigError> {
    let mut allowed: Vec<String> = Vec::new();
    for name in names {
        if allowed.contains(name) {
            return fail(format!("{label}: {kind} {name} is listed twice"));
        }
        let Some(permissions) = registered(name) else {
            return fail(format!(
                "{label}: {kind} {name} is not registered (register {kind}s before the slots that use them)"
            ));
        };
        let missing: Vec<&str> = surface_permissions.map_or_else(Vec::new, |granted| {
            permissions
                .iter()
                .filter(|p| !granted.contains(p))
                .map(String::as_str)
                .collect()
        });
        if !missing.is_empty() {
            return fail(format!(
                "{label}: {kind} {name} needs permissions the slot does not require ({}); add them to the slot's permissions",
                missing.join(", ")
            ));
        }
        allowed.push(name.clone());
    }
    Ok(allowed)
}

/// What a region or menu adds to the slot it registers.
pub(crate) struct SlotExtras<H> {
    pub(crate) region: Option<RegisteredRegion<H>>,
    pub(crate) menu: Option<RegisteredMenu>,
}

impl<H> Default for SlotExtras<H> {
    fn default() -> Self {
        Self {
            region: None,
            menu: None,
        }
    }
}

pub(crate) fn register_slot<H>(
    registry: &mut Registry<H>,
    name: &str,
    options: &SlotOptions<H>,
    extras: SlotExtras<H>,
) -> Result<(), ConfigError> {
    let label = format!("slot {name}");
    assert_new(registry.slot(name).is_some(), &label)?;
    let context = compile_schema(&options.context, &format!("{label} context"))?;
    let permissions = options.permissions.clone();
    let resources = allowlist(
        &label,
        "resource",
        &options.resources,
        &|n| registry.resource(n).map(|r| r.permissions.clone()),
        Some(&permissions),
    )?;
    let actions = allowlist(
        &label,
        "action",
        &options.actions,
        &|n| registry.action(n).map(|a| a.permissions.clone()),
        Some(&permissions),
    )?;
    let records = slot_records(&label, options.records.as_ref())?;
    let classes = access_classes(
        &label,
        &options.access_classes,
        &context_properties(&context.json),
    )?;
    let record = RegisteredSlot {
        name: name.to_owned(),
        version: options.version.clone(),
        description: options.description.clone(),
        context,
        permissions,
        resources,
        actions,
        records,
        access_classes: classes,
        catalog: check_catalog(&label, options.catalog.as_ref())?,
        region: extras.region,
        menu: extras.menu,
    };
    commit(registry, &label, record, |r| &mut r.slots)
}
