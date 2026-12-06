use laravel::config::Section;

/// The Console as an Eachform host (DF-1 spike, `docs/dogfood/spike.md`). Off unless
/// `EACHFORM_CONSOLE_FEATURES` is set: then the Console behaves exactly as without the spike, and
/// its Eachform routes answer the same 404 as any unknown path.
#[derive(Debug, Clone, Section)]
pub struct ConsoleFeatures {
    /// Break-glass: features in the Console are on only when this is `true`. Read at startup.
    #[env("EACHFORM_CONSOLE_FEATURES", default = false)]
    pub enabled: bool,

    /// The Console's runtime, origin only. Plain `http:` only to a loopback host (ADR-0010).
    #[env("EACHFORM_CONSOLE_RUNTIME_URL")]
    pub runtime_url: Option<String>,

    /// The key id the runtime accepts (`EACHFORM_RUNTIME_KEYS` on the runtime's side).
    #[env("EACHFORM_CONSOLE_RUNTIME_KEY_ID")]
    pub runtime_key_id: Option<String>,

    /// That key's secret, lower-case hex, at least 32 bytes. Never logged.
    #[env("EACHFORM_CONSOLE_RUNTIME_SECRET")]
    pub runtime_secret: Option<String>,

    /// The Console's app id in its own control plane.
    #[env("EACHFORM_CONSOLE_APP_ID", default = "console")]
    pub app_id: String,

    /// The environment the Console's runtime serves.
    #[env("EACHFORM_CONSOLE_ENVIRONMENT", default = "development")]
    pub environment: String,

    /// The Console's public origins, comma-separated, exactly as browsers send `Origin`. A
    /// browser request with any other `Origin` is refused. Default: `APP_URL`'s origin.
    #[env("EACHFORM_CONSOLE_ALLOWED_ORIGINS")]
    pub allowed_origins: Option<String>,

    /// Deadline of one runtime call, in milliseconds.
    #[env("EACHFORM_CONSOLE_RUNTIME_TIMEOUT_MS", default = 1000)]
    pub runtime_timeout_ms: u64,
}
