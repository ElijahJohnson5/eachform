use laravel::config::Section;

/// Studio inside the Console (DF-8b, `docs/dogfood/console-studio.md`): the relay to the
/// authoring engine (`eachform authoring serve`) and to the Console's own Studio API. Off unless
/// Console features are on **and** every required setting here is set (D7): with none set,
/// features work and Studio does not exist (no route, no launcher); with some set, startup stops
/// naming the missing ones. Secrets are never logged.
#[derive(Debug, Clone, Section)]
pub struct ConsoleStudio {
    /// The engine process, origin only (`http://127.0.0.1:8790`). Plain `http:` only to a
    /// loopback host.
    #[env("EACHFORM_CONSOLE_STUDIO_ENGINE_URL")]
    pub engine_url: Option<String>,

    /// The key id the engine accepts (`EACHFORM_AUTHORING_KEYS` on its side).
    #[env("EACHFORM_CONSOLE_STUDIO_ENGINE_KEY_ID")]
    pub engine_key_id: Option<String>,

    /// That key's secret, lower-case hex, at least 32 bytes. Never logged.
    #[env("EACHFORM_CONSOLE_STUDIO_ENGINE_SECRET")]
    pub engine_secret: Option<String>,

    /// The control plane Studio sessions come from: this Console's own URL (`APP_URL`'s origin,
    /// say). Plain `http:` only to `127.0.0.1` or `[::1]`; `https` is TLS 1.3 with ML-KEM hybrid.
    #[env("EACHFORM_CONSOLE_STUDIO_CONTROL_PLANE_URL")]
    pub control_plane_url: Option<String>,

    /// A Studio broker token for the `console` app's environment (Runtime credentials, "Studio
    /// broker"). Exchanged for one single-use session per call; never leaves the relay or a log.
    #[env("EACHFORM_CONSOLE_STUDIO_BROKER_TOKEN")]
    pub broker_token: Option<String>,

    /// PEM file of the CA that signs an `https` control plane's certificate (the OS roots
    /// otherwise). Optional.
    #[env("EACHFORM_CONSOLE_STUDIO_CA_FILE")]
    pub ca_file: Option<String>,
}

/// What the Studio settings amount to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StudioSettings {
    /// None set: no Studio, nothing said.
    Unset,
    /// Every required one set.
    Complete,
    /// Some set: these, by variable name, are missing.
    Partial(Vec<&'static str>),
}

impl ConsoleStudio {
    fn required(&self) -> [(&'static str, &Option<String>); 5] {
        [
            ("EACHFORM_CONSOLE_STUDIO_ENGINE_URL", &self.engine_url),
            ("EACHFORM_CONSOLE_STUDIO_ENGINE_KEY_ID", &self.engine_key_id),
            ("EACHFORM_CONSOLE_STUDIO_ENGINE_SECRET", &self.engine_secret),
            ("EACHFORM_CONSOLE_STUDIO_CONTROL_PLANE_URL", &self.control_plane_url),
            ("EACHFORM_CONSOLE_STUDIO_BROKER_TOKEN", &self.broker_token),
        ]
    }

    /// Whether Studio is set up, not at all, or half (the CA file alone counts as half).
    pub fn settings(&self) -> StudioSettings {
        let set = |value: &Option<String>| value.as_deref().is_some_and(|v| !v.trim().is_empty());
        let missing: Vec<_> = self
            .required()
            .into_iter()
            .filter(|(_, value)| !set(value))
            .map(|(name, _)| name)
            .collect();
        if missing.is_empty() {
            StudioSettings::Complete
        } else if missing.len() == self.required().len() && !set(&self.ca_file) {
            StudioSettings::Unset
        } else {
            StudioSettings::Partial(missing)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn complete() -> ConsoleStudio {
        ConsoleStudio {
            engine_url: Some("http://127.0.0.1:8790".to_owned()),
            engine_key_id: Some("console".to_owned()),
            engine_secret: Some("ab".repeat(32)),
            control_plane_url: Some("http://127.0.0.1:8000".to_owned()),
            broker_token: Some("efm_broker".to_owned()),
            ca_file: None,
        }
    }

    #[test]
    fn studio_is_unset_complete_or_half_set() {
        assert_eq!(ConsoleStudio::default().settings(), StudioSettings::Unset);
        assert_eq!(complete().settings(), StudioSettings::Complete);
        let half = ConsoleStudio {
            broker_token: Some(" ".to_owned()),
            engine_secret: None,
            ..complete()
        };
        assert_eq!(
            half.settings(),
            StudioSettings::Partial(vec![
                "EACHFORM_CONSOLE_STUDIO_ENGINE_SECRET",
                "EACHFORM_CONSOLE_STUDIO_BROKER_TOKEN"
            ])
        );
        let ca_only = ConsoleStudio {
            ca_file: Some("/ca.pem".to_owned()),
            ..ConsoleStudio::default()
        };
        assert!(matches!(ca_only.settings(), StudioSettings::Partial(missing) if missing.len() == 5));
    }
}
