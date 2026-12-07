//! `eachform-describe`: prints the Console's DF-4 probe answer (`probeVersion` 1, `describe`,
//! `contract`, `catalog`) on stdout for `eachform check`, `contracts sync` and `doctor`
//! (`apps/management/eachform.json`). It boots nothing: no database, runtime or running app.
//! It reads the Console's settings from the environment, and `EACHFORM_APP` and
//! `EACHFORM_ENVIRONMENT` (set by the CLI) win over them. Errors go to stderr.

use std::io::Write as _;
use std::process::ExitCode;

use app::config::console_features::ConsoleFeatures;
use app::eachform::describe;

fn var(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.trim().is_empty())
}

fn config() -> ConsoleFeatures {
    ConsoleFeatures {
        features: var("EACHFORM_CONSOLE_FEATURES"),
        runtime_url: var("EACHFORM_CONSOLE_RUNTIME_URL"),
        runtime_key_id: var("EACHFORM_CONSOLE_RUNTIME_KEY_ID"),
        runtime_secret: var("EACHFORM_CONSOLE_RUNTIME_SECRET"),
        runtime_ca_file: var("EACHFORM_CONSOLE_RUNTIME_CA_FILE"),
        app_id: var("EACHFORM_APP")
            .or_else(|| var("EACHFORM_CONSOLE_APP_ID"))
            .unwrap_or_else(|| "console".to_owned()),
        environment: var("EACHFORM_ENVIRONMENT")
            .or_else(|| var("EACHFORM_CONSOLE_ENVIRONMENT"))
            .unwrap_or_else(|| "development".to_owned()),
        provider: var("EACHFORM_CONSOLE_PROVIDER").unwrap_or_else(|| "eachform".to_owned()),
        allowed_origins: var("EACHFORM_CONSOLE_ALLOWED_ORIGINS"),
        // The probe exports the contract only: it never opens feature storage.
        storage_database_url: None,
        environment_id: None,
        guard_fleet: None,
    }
}

fn main() -> ExitCode {
    let app_url = var("APP_URL").unwrap_or_default();
    let answer = match describe::probe_answer(&config(), &app_url) {
        Ok(answer) => answer,
        Err(why) => {
            let _ = writeln!(std::io::stderr(), "eachform-describe: {why}");
            return ExitCode::FAILURE;
        }
    };
    let mut stdout = std::io::stdout().lock();
    match serde_json::to_writer(&mut stdout, &answer).map(|()| writeln!(stdout)) {
        Ok(Ok(())) => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    }
}
