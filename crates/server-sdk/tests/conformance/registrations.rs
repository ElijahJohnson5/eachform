//! Builds a server from a registrations document (`registrations/*.json`), as
//! `registrations.ts` does for the TS SDK.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use eachform_server::{
    AccessCall, AccessClassOptions, ActionCall, ActionHandler, ActionOptions, ActionRunner, Anchor,
    Authorization, BoxFuture, CatalogOptions, CatalogRelationship, ComponentOptions,
    EachformServerBuilder, GuardErrorCodes, HookOptions, HostError, NavEntry, NavPages,
    NavigationOptions, PageCall, PageNavigation, PageSurfaceOptions, RecordAccess, RecordCall,
    RegionOptions, ResourceCall, ResourceHandler, ResourceOptions, SlotOptions, SlotRecords,
    WritableAnchor, protocol_schema,
};
use serde_json::{Map, Value, json};

use crate::support::{read_json, str_of, suite_dir};

/// The host type of the conformance server: the suite's hosts carry nothing beyond the context.
pub(crate) type Host = ();

pub(crate) fn registrations(name: &str) -> Value {
    read_json(&suite_dir().join(format!("registrations/{name}.json")))
}

/// A registration's schema: inline, or `{ "$protocolSchema": name }`.
fn schema(value: &Value) -> Value {
    match value.get("$protocolSchema").and_then(Value::as_str) {
        Some(name) => {
            protocol_schema(name).unwrap_or_else(|| panic!("unknown protocol schema {name}"))
        }
        None => value.clone(),
    }
}

fn opt_str(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_owned)
}

fn strings(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn object(value: Option<&Value>) -> Map<String, Value> {
    value
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default()
}

fn catalog(value: Option<&Value>) -> Option<CatalogOptions> {
    let value = value?;
    Some(CatalogOptions {
        authorable: value.get("authorable").and_then(Value::as_bool),
        meaning: opt_str(value, "meaning"),
        relationships: value
            .get("relationships")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .map(|item| CatalogRelationship {
                        field: str_of(item, "field").to_owned(),
                        entity: str_of(item, "entity").to_owned(),
                        target: opt_str(item, "target"),
                        label: opt_str(item, "label"),
                        description: opt_str(item, "description"),
                    })
                    .collect()
            })
            .unwrap_or_default(),
        effect: value
            .get("effect")
            .and_then(|effect| opt_str(effect, "description")),
        roles: value.get("roles").map(|roles| strings(Some(roles))),
    })
}

/// A verdict as an answer: `throw` errs, `deny` denies, anything else (absent too) allows.
fn verdict(value: Option<&str>) -> Result<Authorization, HostError> {
    match value {
        Some("throw") => Err("conformance: authorize throws".into()),
        Some("deny") => Ok(Authorization::Deny),
        _ => Ok(Authorization::Allow),
    }
}

fn allow_if(allowed: bool) -> Result<Authorization, HostError> {
    Ok(if allowed {
        Authorization::Allow
    } else {
        Authorization::Deny
    })
}

/// An access class's rule: a verdict, or `{ anchors }` (a null anchor or a listed one).
fn access_rule(value: Option<&Value>) -> Arc<dyn eachform_server::AccessAuthorizer<Host>> {
    if let Some(anchors) = value.and_then(|v| v.get("anchors")) {
        let anchors = strings(Some(anchors));
        return Arc::new(move |call: &AccessCall<'_, Host>| {
            allow_if(call.anchor.is_none_or(|a| anchors.iter().any(|x| x == a)))
        });
    }
    let rule = value.and_then(Value::as_str).map(str::to_owned);
    Arc::new(move |_: &AccessCall<'_, Host>| verdict(rule.as_deref()))
}

/// A slot's records rule: a verdict, or `{ accesses }`.
fn records_rule(value: Option<&Value>) -> Arc<dyn eachform_server::RecordAuthorizer<Host>> {
    if let Some(accesses) = value.and_then(|v| v.get("accesses")) {
        let accesses = strings(Some(accesses));
        return Arc::new(move |call: &RecordCall<'_, Host>| {
            let wanted = match call.access {
                RecordAccess::Read => "read",
                RecordAccess::Write => "write",
            };
            allow_if(accesses.iter().any(|a| a == wanted))
        });
    }
    let rule = value.and_then(Value::as_str).map(str::to_owned);
    Arc::new(move |_: &RecordCall<'_, Host>| verdict(rule.as_deref()))
}

fn page_rule(value: Option<&Value>) -> Arc<dyn eachform_server::PageAuthorizer<Host>> {
    let rule = value.and_then(Value::as_str).map(str::to_owned);
    Arc::new(move |_: &PageCall<'_, Host>| verdict(rule.as_deref()))
}

fn access_classes(value: Option<&Value>) -> Vec<(String, AccessClassOptions<Host>)> {
    object(value)
        .into_iter()
        .map(|(name, spec)| {
            let anchor = &spec["anchor"];
            let options = AccessClassOptions {
                description: str_of(&spec, "description").to_owned(),
                anchor: Anchor {
                    entity: str_of(anchor, "entity").to_owned(),
                    context: opt_str(anchor, "context"),
                },
                operations: strings(spec.get("operations")),
                roles: object(spec.get("roles"))
                    .into_iter()
                    .map(|(operation, names)| (operation, strings(Some(&names))))
                    .collect(),
                writable: spec.get("writable").map(|writable| WritableAnchor {
                    field: str_of(writable, "field").to_owned(),
                    not: strings(writable.get("not")),
                    description: str_of(writable, "description").to_owned(),
                }),
                authorize: Some(access_rule(spec.get("authorize"))),
            };
            (name, options)
        })
        .collect()
}

fn records(value: Option<&Value>) -> Option<SlotRecords<Host>> {
    let value = value?;
    Some(SlotRecords {
        authorize: Some(records_rule(value.get("authorize"))),
        collections: value.get("collections").map(|collections| {
            object(Some(collections))
                .into_iter()
                .map(|(feature, names)| (feature, strings(Some(&names))))
                .collect()
        }),
    })
}

/// A resource whose authorization is the case's verdict and whose value is its `resolve`
/// (`null`: not found; absent: `{}`).
struct ScriptedResource {
    verdict: String,
    value: Option<Value>,
}

impl ResourceHandler<Host> for ScriptedResource {
    fn authorize<'a>(
        &'a self,
        _call: &'a ResourceCall<'a, Host>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>> {
        Box::pin(async move {
            match self.verdict.as_str() {
                "throw" => Err("conformance: authorize throws".into()),
                "deny" => Ok(Authorization::Deny),
                _ => Ok(Authorization::Allow),
            }
        })
    }

    fn resolve<'a>(
        &'a self,
        _call: &'a ResourceCall<'a, Host>,
    ) -> BoxFuture<'a, Result<Option<Value>, HostError>> {
        Box::pin(async move { Ok(self.value.clone()) })
    }
}

/// What the runner learns from the server's host callbacks: how many stalled (an `authorize:
/// never` or `runs: never` that started), so it moves the deadline clock only then.
#[derive(Debug, Clone, Default)]
pub(crate) struct Driver {
    pub(crate) stalled: Arc<AtomicUsize>,
}

impl Driver {
    pub(crate) fn stalled(&self) -> usize {
        self.stalled.load(Ordering::SeqCst)
    }

    /// A future that never resolves, after telling the runner a callback stalled.
    fn stall<T>(&self) -> impl Future<Output = T> + use<T> {
        self.stalled.fetch_add(1, Ordering::SeqCst);
        std::future::pending()
    }
}

/// An action as a registrations document scripts it.
struct ScriptedAction {
    authorize: String,
    runs: String,
    value: Value,
    driver: Driver,
}

impl ActionHandler<Host> for ScriptedAction {
    fn authorize<'a>(
        &'a self,
        _call: &'a ActionCall<'a, Host>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>> {
        if self.authorize == "never" {
            return Box::pin(self.driver.stall());
        }
        Box::pin(std::future::ready(verdict(Some(&self.authorize))))
    }

    fn run<'a>(
        &'a self,
        _call: &'a ActionCall<'a, Host>,
    ) -> BoxFuture<'a, Result<Value, HostError>> {
        match self.runs.as_str() {
            "never" => Box::pin(self.driver.stall()),
            "throw" => Box::pin(std::future::ready(Err("conformance: run throws".into()))),
            _ => Box::pin(std::future::ready(Ok(self.value.clone()))),
        }
    }
}

/// Members each registration kind may have; anything else fails the run loudly.
fn known_members(kind: &str) -> &'static [&'static str] {
    match kind {
        "resource" => &["input", "output", "permissions", "authorize", "resolve"],
        "action" => &[
            "input",
            "output",
            "permissions",
            "timeoutMs",
            "authorize",
            "run",
            "runs",
        ],
        "hook" => &["input", "deadlineMs", "errorCodes"],
        "slot" => &[
            "context",
            "permissions",
            "resources",
            "actions",
            "records",
            "accessClasses",
        ],
        "pageSurface" => &[
            "context",
            "permissions",
            "resources",
            "actions",
            "records",
            "recordContext",
            "accessClasses",
            "navigation",
            "authorize",
        ],
        "block" => &["label", "props"],
        "region" => &[
            "label",
            "context",
            "blocks",
            "permissions",
            "resources",
            "modes",
            "accessClasses",
            "timeoutMs",
        ],
        "navigation" => &["label", "entries", "pages", "timeoutMs"],
        _ => panic!("unknown registration kind {kind}"),
    }
}

fn check_members(entry: &Value) {
    let kind = str_of(entry, "kind");
    let known = known_members(kind);
    for key in object(Some(entry)).keys() {
        let common = ["kind", "name", "version", "description", "catalog"].contains(&key.as_str());
        assert!(
            common || known.contains(&key.as_str()),
            "registration member {kind}.{key} is not covered by the Rust runner"
        );
    }
    // Region `modes` drive the TS SDK's preview modes only; the contract does not carry them.
}

fn register(
    builder: EachformServerBuilder<Host>,
    entry: &Value,
    driver: &Driver,
) -> EachformServerBuilder<Host> {
    check_members(entry);
    let name = str_of(entry, "name");
    let version = str_of(entry, "version").to_owned();
    let description = str_of(entry, "description").to_owned();
    let catalog = catalog(entry.get("catalog"));
    match str_of(entry, "kind") {
        "resource" => {
            let value = match entry.get("resolve") {
                None => Some(json!({})),
                Some(Value::Null) => None,
                Some(value) => Some(value.clone()),
            };
            let handler = ScriptedResource {
                verdict: opt_str(entry, "authorize").unwrap_or_else(|| "allow".to_owned()),
                value,
            };
            let mut options = ResourceOptions::new(
                version,
                description,
                schema(&entry["input"]),
                schema(&entry["output"]),
                handler,
            );
            options.permissions = strings(entry.get("permissions"));
            options.catalog = catalog;
            builder.resource(name, options)
        }
        "action" => {
            let handler = ScriptedAction {
                authorize: opt_str(entry, "authorize").unwrap_or_else(|| "allow".to_owned()),
                runs: opt_str(entry, "runs").unwrap_or_else(|| "return".to_owned()),
                value: entry.get("run").cloned().unwrap_or_else(|| json!({})),
                driver: driver.clone(),
            };
            let mut runner = ActionRunner::new(handler);
            if let Some(timeout) = entry.get("timeoutMs").and_then(Value::as_u64) {
                runner = runner.timeout_ms(timeout);
            }
            let options = ActionOptions {
                version,
                description,
                input: schema(&entry["input"]),
                output: schema(&entry["output"]),
                permissions: strings(entry.get("permissions")),
                catalog,
            };
            builder.action_with(name, options, runner)
        }
        "hook" => {
            let codes = entry.get("errorCodes");
            builder.hook(
                name,
                HookOptions {
                    version,
                    description,
                    input: schema(&entry["input"]),
                    deadline_ms: entry["deadlineMs"].as_u64().unwrap_or(u64::MAX),
                    error_codes: GuardErrorCodes {
                        denied: codes.and_then(|codes| opt_str(codes, "denied")),
                        unavailable: codes.and_then(|codes| opt_str(codes, "unavailable")),
                    },
                    catalog,
                },
            )
        }
        "slot" => builder.slot(
            name,
            SlotOptions {
                version,
                description,
                context: schema(&entry["context"]),
                permissions: strings(entry.get("permissions")),
                resources: strings(entry.get("resources")),
                actions: strings(entry.get("actions")),
                records: records(entry.get("records")),
                access_classes: access_classes(entry.get("accessClasses")),
                catalog,
            },
        ),
        "pageSurface" => builder.page_surface(
            name,
            PageSurfaceOptions {
                version,
                description,
                context: schema(&entry["context"]),
                permissions: strings(entry.get("permissions")),
                resources: strings(entry.get("resources")),
                actions: strings(entry.get("actions")),
                records: records(entry.get("records")),
                record_context: opt_str(entry, "recordContext"),
                access_classes: access_classes(entry.get("accessClasses")),
                navigation: entry.get("navigation").map(|navigation| PageNavigation {
                    placement: str_of(navigation, "placement").to_owned(),
                    description: str_of(navigation, "description").to_owned(),
                }),
                catalog,
                authorize: Some(page_rule(entry.get("authorize"))),
            },
        ),
        "block" => builder.block(
            name,
            ComponentOptions {
                version,
                description,
                label: opt_str(entry, "label"),
                props: schema(&entry["props"]),
                catalog,
            },
        ),
        "region" => builder.region(
            name,
            RegionOptions {
                version,
                description,
                label: str_of(entry, "label").to_owned(),
                context: schema(&entry["context"]),
                blocks: strings(entry.get("blocks")),
                permissions: strings(entry.get("permissions")),
                resources: strings(entry.get("resources")),
                access_classes: access_classes(entry.get("accessClasses")),
                timeout_ms: entry.get("timeoutMs").and_then(Value::as_u64),
                catalog,
            },
        ),
        "navigation" => builder.navigation(
            name,
            NavigationOptions {
                version,
                description,
                label: str_of(entry, "label").to_owned(),
                entries: entry["entries"]
                    .as_array()
                    .map(|entries| {
                        entries
                            .iter()
                            .map(|item| NavEntry {
                                id: str_of(item, "id").to_owned(),
                                label: str_of(item, "label").to_owned(),
                                href: str_of(item, "href").to_owned(),
                                reserved: item
                                    .get("reserved")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false),
                                roles: item.get("roles").map(|roles| strings(Some(roles))),
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
                pages: entry.get("pages").map(|pages| NavPages {
                    surface: str_of(pages, "surface").to_owned(),
                    href: str_of(pages, "href").to_owned(),
                }),
                timeout_ms: entry.get("timeoutMs").and_then(Value::as_u64),
                catalog,
            },
        ),
        kind => panic!("unknown registration kind {kind}"),
    }
}

/// A builder holding every declaration and registration of `document`.
pub(crate) fn builder_for(document: &Value) -> EachformServerBuilder<Host> {
    builder_with(document, &Driver::default())
}

/// [`builder_for`], its host callbacks reporting to `driver`.
pub(crate) fn builder_with(document: &Value, driver: &Driver) -> EachformServerBuilder<Host> {
    let mut builder = eachform_server::EachformServer::<Host>::builder(
        str_of(document, "appId"),
        str_of(document, "environment"),
    );
    for (name, declared) in object(document.get("permissions")) {
        builder = builder.permission(name, str_of(&declared, "description"));
    }
    for (name, declared) in object(document.get("roles")) {
        builder = builder.role(name, str_of(&declared, "description"));
    }
    for (name, component) in object(document.get("components")) {
        builder = builder.component(
            name,
            ComponentOptions {
                version: str_of(&component, "version").to_owned(),
                description: str_of(&component, "description").to_owned(),
                label: opt_str(&component, "label"),
                props: schema(&component["props"]),
                catalog: catalog(component.get("catalog")),
            },
        );
    }
    for entry in document["register"].as_array().into_iter().flatten() {
        builder = register(builder, entry, driver);
    }
    builder
}
