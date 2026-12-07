use laravel::config::Section;

/// The Console as an Eachform host (DF-7, `docs/dogfood/console-host.md`). Off unless
/// `EACHFORM_CONSOLE_FEATURES` is set (D7): unset, no SDK is built, the host route answers the
/// same 404 as any unknown path and no runtime setting is read, so a self-hosted Console is
/// exactly the product without features.
#[derive(Debug, Clone, Section)]
pub struct ConsoleFeatures {
    /// `on` or `off` (also `true`/`false`, `1`/`0`); read at startup. Unset is off without a
    /// word; an explicit `off` is the break-glass and is logged and audited at startup.
    #[env("EACHFORM_CONSOLE_FEATURES")]
    pub features: Option<String>,

    /// The Console's runtime, origin only. Plain `http:` only to a loopback host; `https` is
    /// TLS 1.3 with X25519MLKEM768 (ADR-0010).
    #[env("EACHFORM_CONSOLE_RUNTIME_URL")]
    pub runtime_url: Option<String>,

    /// The key id the runtime accepts (`EACHFORM_RUNTIME_KEYS` on the runtime's side).
    #[env("EACHFORM_CONSOLE_RUNTIME_KEY_ID")]
    pub runtime_key_id: Option<String>,

    /// That key's secret, lower-case hex, at least 32 bytes. Never logged.
    #[env("EACHFORM_CONSOLE_RUNTIME_SECRET")]
    pub runtime_secret: Option<String>,

    /// PEM file of the CA that signs an `https` runtime's certificate (the OS roots otherwise).
    #[env("EACHFORM_CONSOLE_RUNTIME_CA_FILE")]
    pub runtime_ca_file: Option<String>,

    /// The Console's app id in its own control plane.
    #[env("EACHFORM_CONSOLE_APP_ID", default = "console")]
    pub app_id: String,

    /// The environment of the `console` app this deployment serves.
    #[env("EACHFORM_CONSOLE_ENVIRONMENT", default = "development")]
    pub environment: String,

    /// The organization that provides the Console's features (owns the `console` app).
    #[env("EACHFORM_CONSOLE_PROVIDER", default = "eachform")]
    pub provider: String,

    /// The Console's public origins, comma-separated, exactly as browsers send `Origin`. A
    /// browser request with any other `Origin` is refused. Default: `APP_URL`'s origin.
    #[env("EACHFORM_CONSOLE_ALLOWED_ORIGINS")]
    pub allowed_origins: Option<String>,

    /// Feature storage's own database URL (`postgres://eachform_storage:…@…/<control db>`), under
    /// the role `console:setup` grants `eachform.feature_storage` and nothing else (plan §5.3).
    /// The same TLS parameters as `DATABASE_URL`. Required with features on; never logged.
    #[env("EACHFORM_STORAGE_DATABASE_URL")]
    pub storage_database_url: Option<String>,

    /// The `console` environment's id (`console:setup` prints it). With it and
    /// `EACHFORM_TRUST_ROOT_FILE`, the Console keeps the runtime's signed installation index, so
    /// regions and menus skip the runtime for organizations with nothing installed.
    #[env("EACHFORM_CONSOLE_ENVIRONMENT_ID")]
    pub environment_id: Option<String>,

    /// A guard fleet (ADR-0021) for the Console's two hooks, `name=url,…` (the SDK's
    /// `EACHFORM_GUARD_FLEET` format), with the Console's runtime key. With one, approvals and
    /// installs are evaluated on its first member and keep that member's receipt; its outage is
    /// never bypassed. Unset: the Console's runtime evaluates them.
    #[env("EACHFORM_CONSOLE_GUARD_FLEET")]
    pub guard_fleet: Option<String>,
}

/// What `EACHFORM_CONSOLE_FEATURES` says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Switch {
    /// Never turned on: today's Console, nothing logged or audited.
    Unset,
    /// Features on: the SDK is built and checked at startup.
    On,
    /// Turned off on purpose (the break-glass): defaults everywhere, logged and audited.
    Off,
}

impl Switch {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unset => "unset",
            Self::On => "on",
            Self::Off => "off",
        }
    }
}

impl ConsoleFeatures {
    /// The switch; an error for a value that is neither on nor off, so a typo never half-works.
    pub fn switch(&self) -> Result<Switch, String> {
        let value = self.features.as_deref().map(str::trim).unwrap_or_default();
        match value.to_ascii_lowercase().as_str() {
            "" => Ok(Switch::Unset),
            "on" | "true" | "1" => Ok(Switch::On),
            "off" | "false" | "0" => Ok(Switch::Off),
            _ => Err(format!(
                "EACHFORM_CONSOLE_FEATURES must be `on` or `off`, not `{value}`."
            )),
        }
    }

    /// Whether the Console's features are on. An invalid value is off (startup refuses it).
    pub fn is_on(&self) -> bool {
        self.switch() == Ok(Switch::On)
    }

    /// The allowed origins: the configured list, else `app_url`'s origin; empty when neither
    /// gives one.
    pub fn origins(&self, app_url: &str) -> Vec<String> {
        match self.allowed_origins.as_deref().filter(|list| !list.trim().is_empty()) {
            Some(list) => list
                .split(',')
                .map(str::trim)
                .filter(|origin| !origin.is_empty())
                .map(str::to_owned)
                .collect(),
            None => origin_of(app_url).into_iter().collect(),
        }
    }

    /// The settings features need (runtime and storage) that are missing, by variable name.
    pub fn missing_runtime_settings(&self) -> Vec<&'static str> {
        let blank = |value: &Option<String>| value.as_deref().is_none_or(|v| v.trim().is_empty());
        [
            ("EACHFORM_CONSOLE_RUNTIME_URL", &self.runtime_url),
            ("EACHFORM_CONSOLE_RUNTIME_KEY_ID", &self.runtime_key_id),
            ("EACHFORM_CONSOLE_RUNTIME_SECRET", &self.runtime_secret),
            ("EACHFORM_STORAGE_DATABASE_URL", &self.storage_database_url),
        ]
        .into_iter()
        .filter(|(_, value)| blank(value))
        .map(|(name, _)| name)
        .collect()
    }
}

/// `scheme://host[:port]` of an absolute `http(s)` URL.
fn origin_of(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    (!authority.is_empty()).then(|| format!("{scheme}://{}", authority.to_ascii_lowercase()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn with(features: Option<&str>) -> ConsoleFeatures {
        ConsoleFeatures {
            features: features.map(str::to_owned),
            ..ConsoleFeatures::default()
        }
    }

    #[test]
    fn the_switch_is_on_off_or_unset() {
        assert_eq!(with(None).switch(), Ok(Switch::Unset));
        assert_eq!(with(Some(" ")).switch(), Ok(Switch::Unset));
        assert_eq!(with(Some("on")).switch(), Ok(Switch::On));
        assert_eq!(with(Some("TRUE")).switch(), Ok(Switch::On));
        assert_eq!(with(Some("off")).switch(), Ok(Switch::Off));
        assert!(with(Some("yes")).switch().is_err());
        assert!(!with(Some("yes")).is_on());
    }

    #[test]
    fn origins_default_to_app_url() {
        let config = with(None);
        assert_eq!(config.origins("http://127.0.0.1:8000/x"), ["http://127.0.0.1:8000"]);
        assert!(config.origins("not a url").is_empty());
        let listed = ConsoleFeatures {
            allowed_origins: Some("https://a.test, https://b.test".to_owned()),
            ..ConsoleFeatures::default()
        };
        assert_eq!(listed.origins("http://ignored"), ["https://a.test", "https://b.test"]);
    }
}
