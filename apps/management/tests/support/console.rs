//! The Console with its own features on, as its host tests run it: the loopback fake runtime
//! (`fake_runtime.rs`) and feature storage under the storage role (`storage.rs`).
//!
//! Every such test starts with [`start`], never with the fake runtime alone. A page or panel
//! that reads records reads them through the storage role, so the role, its database and its
//! grants must exist before the first request. Tests used to rely on another test having made
//! them: a full run after the storage database was dropped (a cleanup, a fresh cluster) failed
//! whichever record-reading test came before the first one that made it, with the page's
//! ordinary 404 (the SDK drops a panel whose records it cannot read).

use laravel::foundation::ApplicationBuilder;
use laravel::testing::prelude::*;

use super::{fake_runtime, storage};

/// The test app with features on, pointed at the fake runtime and the shared storage database;
/// add settings before `create()`.
pub fn configure() -> ApplicationBuilder {
    configure_with_storage(&storage::url())
}

/// [`configure`] with feature storage at `storage_url`.
pub fn configure_with_storage(storage_url: &str) -> ApplicationBuilder {
    let url = fake_runtime::bind();
    app::testing::configure().with_envs([
        ("EACHFORM_CONSOLE_FEATURES", "on".to_owned()),
        ("EACHFORM_CONSOLE_RUNTIME_URL", url),
        ("EACHFORM_CONSOLE_RUNTIME_KEY_ID", fake_runtime::KEY_ID.to_owned()),
        ("EACHFORM_CONSOLE_RUNTIME_SECRET", fake_runtime::secret_hex()),
        ("EACHFORM_STORAGE_DATABASE_URL", storage_url.to_owned()),
    ])
}

/// The test app with features on.
pub fn with_features() -> Application {
    configure().create()
}

/// Serves the fake runtime and makes the app's feature storage ready, whatever ran before
/// (idempotent, safe to race).
pub async fn start() {
    fake_runtime::serve();
    storage::prepare_database(&storage_database()).await;
}

/// The database the app's `EACHFORM_STORAGE_DATABASE_URL` names.
pub fn storage_database() -> String {
    let url = laravel::config()
        .section::<app::config::console_features::ConsoleFeatures>()
        .storage_database_url
        .clone()
        .unwrap();
    let path = url.split_once("://").unwrap().1.split('?').next().unwrap();
    path.rsplit_once('/').unwrap().1.to_owned()
}
