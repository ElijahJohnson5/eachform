use laravel::config::database::{ConnectionConfig, Database};
use laravel::config::{self, Env};

/// The named connection of the feature-storage pool.
pub const FEATURE_STORAGE: &str = "feature_storage";

#[config::section]
fn database(env: &Env) -> Database {
    let mut database = Database::from_env(env);

    database
        .add_connection(
            "postgres",
            ConnectionConfig::new("postgres://postgres@127.0.0.1/laravel"),
        )
        .apply_env(env);

    // DF-1 spike (plan §5.3 condition 1): feature records through a pool of their own, under a
    // role that may use only `eachform.feature_storage`. Registered only when configured.
    if let Some(url) = env.get::<String>("EACHFORM_STORAGE_DATABASE_URL") {
        database.add_connection(FEATURE_STORAGE, ConnectionConfig::new(url).max_connections(5));
    }

    database
}
