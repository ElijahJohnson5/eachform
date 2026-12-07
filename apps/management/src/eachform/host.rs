//! The Console's SDK instance: built once, at startup, only when `EACHFORM_CONSOLE_FEATURES` is
//! on (D7). Every setting is checked then, so a half-configured Console stops at startup with
//! what is missing instead of half-working. With features unset, nothing here runs.
//!
//! The switch itself is logged at startup and audited when it changes: turning features off
//! where they were on is the break-glass (plan §5.2), and the audit log says when it happened.

use std::path::Path;
use std::sync::{Arc, OnceLock};

use eachform_server::protocol::signature::TrustRoot;
use eachform_server::{
    EachformServer, EachformServerBuilder, GUARD_FLEET_ENV, InstallationIndexOptions, RuntimeConfig,
    guard_fleet_from_env,
};
use laravel::container::Inject;
use serde_json::json;

use crate::actions::access::{Actor, Trace};
use crate::actions::audit;
use crate::config::console_features::{ConsoleFeatures, Switch};
use crate::config::console_studio::ConsoleStudio;
use crate::config::registry::Registry;
use crate::eachform::ConsoleSession;
use crate::eachform::action_audit::ConsoleActionAudit;
use crate::eachform::submit_audit::ConsoleSubmitAudit;
use crate::eachform::{contract, storage, studio};
use crate::models::{AuditEvent, Organization};
use crate::support::errors::RegistryError;

/// Where the browser routes are mounted. A request names its organization right below it
/// (`/api/eachform/orgs/{org}/slots`); the adapter strips that part, so the SDK and `eachform
/// doctor` (`GET /api/eachform/slots` → 405) see this base path.
pub const BASE_PATH: &str = "/api/eachform";

/// The audit actions of the switch.
const SWITCH_ACTION: &str = "console.features.";

/// The Console's Eachform host SDK, shared by every request.
#[derive(Debug, Clone)]
pub struct ConsoleHost {
    pub server: EachformServer<ConsoleSession>,
    /// The installation index refresh, started by the first request that uses the SDK (not at
    /// startup: `migrate` and `console:setup` boot the app too and never serve).
    index_refresh: Arc<OnceLock<()>>,
}

impl ConsoleHost {
    pub fn new(server: EachformServer<ConsoleSession>) -> Self {
        Self {
            server,
            index_refresh: Arc::new(OnceLock::new()),
        }
    }

    /// Starts the background refresh of the installation index once per process (nothing when
    /// no index is configured).
    fn start_index_refresh(&self) {
        self.index_refresh.get_or_init(|| {
            if self.server.spawn_installation_index_refresh().is_some() {
                tracing::info!(target: "eachform.console", "refreshing the installation index");
            }
        });
    }
}

/// The Console's registrations for `app_id`/`environment`, mounted at [`BASE_PATH`] and
/// accepting `origins` (none: every browser request with an `Origin` is refused).
pub fn builder(app_id: &str, environment: &str, origins: &[String]) -> EachformServerBuilder<ConsoleSession> {
    let builder = EachformServer::builder(app_id, environment).base_path(BASE_PATH);
    let builder = if origins.is_empty() {
        builder
    } else {
        builder.allowed_origins(origins.iter().cloned())
    };
    contract::register(builder)
}

/// Builds and checks a server, D4 included; the error names what is wrong.
pub fn build(builder: EachformServerBuilder<ConsoleSession>) -> Result<EachformServer<ConsoleSession>, String> {
    let server = builder.build().map_err(|error| error.to_string())?;
    let exported = server.export_contract().map_err(|error| error.to_string())?;
    contract::check_recovery_paths(&exported.bundle)?;
    server.export_catalog().map_err(|error| error.to_string())?;
    Ok(server)
}

/// Container factory: the SDK with its runtime, from config. Only resolved with features on.
pub fn from_config(config: &ConsoleFeatures) -> laravel::Result<ConsoleHost> {
    let fail = |what: String| {
        RegistryError::invalid(format!(
            "EACHFORM_CONSOLE_FEATURES is on, but the Console cannot serve features: {what}. Set it, or unset EACHFORM_CONSOLE_FEATURES (see docs/dogfood/console-host.md)."
        ))
    };
    if config.switch().map_err(RegistryError::invalid)? != Switch::On {
        return Err(RegistryError::invalid(
            "Console features are not on (EACHFORM_CONSOLE_FEATURES)",
        ));
    }
    let missing = config.missing_runtime_settings();
    if !missing.is_empty() {
        return Err(fail(format!("{} missing", missing.join(", "))));
    }
    let origins = config.origins(&laravel::config().app.url);
    if origins.is_empty() {
        return Err(fail(
            "no allowed origin (EACHFORM_CONSOLE_ALLOWED_ORIGINS, or APP_URL)".to_owned(),
        ));
    }
    let mut runtime = RuntimeConfig::new(
        config.runtime_url.clone().unwrap_or_default(),
        config.runtime_key_id.clone().unwrap_or_default(),
        config.runtime_secret.clone().unwrap_or_default(),
    );
    runtime.ca_file = config
        .runtime_ca_file
        .clone()
        .filter(|path| !path.is_empty())
        .map(Into::into);
    let ca_file = runtime.ca_file.clone();
    let storage = storage::connect(config.storage_database_url.as_deref().unwrap_or_default()).map_err(fail)?;
    let mut builder = builder(&config.app_id, &config.environment, &origins)
        .runtime(runtime)
        .storage(Arc::new(storage))
        .on_submit_audit(ConsoleSubmitAudit)
        .on_audit(ConsoleActionAudit);
    if let Some(index) = installation_index(config).map_err(fail)? {
        builder = builder.installation_index(index);
    }
    for (name, mut member) in guard_fleet(config).map_err(fail)? {
        member.ca_file.clone_from(&ca_file);
        builder = builder.guard_fleet(name, member);
    }
    // Studio (DF-8b): only with its own settings too; half of them stops startup.
    if let Some(options) = studio::options(laravel::config().section::<ConsoleStudio>(), &origins).map_err(|what| {
        RegistryError::invalid(format!(
            "Console features are on, but Studio cannot start: {what} (see docs/dogfood/console-studio.md)."
        ))
    })? {
        tracing::info!(target: "eachform.console", engine = %options.authoring.as_ref().map(|a| a.engine.url.as_str()).unwrap_or_default(), "Studio is on");
        builder = builder.studio(options);
    }
    let server = build(builder).map_err(fail)?;
    Ok(ConsoleHost::new(server))
}

/// The guard fleet of `EACHFORM_CONSOLE_GUARD_FLEET`, with the Console's runtime key (none
/// when unset).
fn guard_fleet(config: &ConsoleFeatures) -> Result<Vec<(String, RuntimeConfig)>, String> {
    let fleet = guard_fleet_from_env(|name| match name {
        GUARD_FLEET_ENV => config.guard_fleet.clone(),
        "EACHFORM_RUNTIME_KEY_ID" => config.runtime_key_id.clone(),
        "EACHFORM_RUNTIME_SECRET" => config.runtime_secret.clone(),
        _ => None,
    })
    .map_err(|error| format!("EACHFORM_CONSOLE_GUARD_FLEET: {error}"))?;
    Ok(fleet.unwrap_or_default())
}

/// The installation index settings, when `EACHFORM_CONSOLE_ENVIRONMENT_ID` names the
/// environment; it then needs the trust root the index's signatures chain to.
fn installation_index(config: &ConsoleFeatures) -> Result<Option<InstallationIndexOptions>, String> {
    let Some(environment_id) = config
        .environment_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    else {
        return Ok(None);
    };
    let Some(path) = laravel::config().section::<Registry>().trust_root_file.clone() else {
        return Err(
            "EACHFORM_CONSOLE_ENVIRONMENT_ID is set, so the installation index needs EACHFORM_TRUST_ROOT_FILE"
                .to_owned(),
        );
    };
    let trust_root = TrustRoot::read(Path::new(&path)).map_err(|_| format!("the trust root {path} cannot be read"))?;
    Ok(Some(InstallationIndexOptions::new(
        trust_root,
        environment_id.to_ascii_lowercase(),
    )))
}

/// The shared instance (features on only). The first call starts the index refresh.
pub async fn resolve() -> laravel::Result<Inject<ConsoleHost>> {
    let host = laravel::resolve::<ConsoleHost>().await?;
    host.start_index_refresh();
    Ok(host)
}

/// Logs the switch at startup and audits it when it changed since the last start. Never fails
/// startup: a database that is not there yet (a first `migrate`) is logged and skipped.
pub async fn record_switch(config: &ConsoleFeatures) {
    let Ok(switch) = config.switch() else {
        return;
    };
    match switch {
        Switch::Unset => return,
        Switch::On => {
            tracing::info!(target: "eachform.console", app = %config.app_id, environment = %config.environment, "Console features are on")
        }
        Switch::Off => tracing::warn!(
            target: "eachform.console",
            "Console features are off (EACHFORM_CONSOLE_FEATURES=off, the break-glass): every slot, page, region and menu shows the Console's defaults and no guard runs"
        ),
    }
    if let Err(error) = audit_switch(switch, &config.provider).await {
        tracing::warn!(target: "eachform.console", error = %error, "could not audit the Console features switch");
    }
}

async fn audit_switch(switch: Switch, provider: &str) -> laravel::Result<()> {
    let action = format!("{SWITCH_ACTION}{}", switch.as_str());
    let last = AuditEvent::query()
        .filter(AuditEvent::action.starts_with(SWITCH_ACTION))
        .order_by(AuditEvent::created_at.desc())
        .order_by(AuditEvent::id.desc())
        .first()
        .await?;
    if last.as_ref().is_some_and(|event| event.action == action) {
        return Ok(());
    }
    let organization = Organization::first_where(Organization::slug.eq(provider)).await?;
    audit::record(
        &Actor::system(),
        &Trace::new(),
        audit::Change {
            action: &action,
            subject_type: "console_features",
            subject_id: "EACHFORM_CONSOLE_FEATURES".to_owned(),
            organization_id: organization.map(|organization| organization.id),
            previous: last.map(|event| json!({ "features": event.action.trim_start_matches(SWITCH_ACTION) })),
            current: Some(json!({ "features": switch.as_str() })),
            ..Default::default()
        },
    )
    .await?;
    Ok(())
}
