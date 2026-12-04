//! `eachform-runtime` binary.
//!
//! ```text
//! eachform-runtime serve [--config <adaptive.local.json>] [--listen <addr:port>] [--policy-file <path>]
//! eachform-runtime serve --control-plane <url> --environment-id <uuid> --credential-file <path>
//!                        --trust-root <path> --cache-dir <dir> [--policy-file <path>]
//!                        [--poll-interval <s>] [--ca-file <pem>] [--allow-plain-http]
//!                        [--listen <addr:port>]
//! eachform-runtime healthcheck [--listen <addr:port>]
//! eachform-runtime version
//! ```
//!
//! The first form is **local mode** (`adaptive.local.json`); `--control-plane` selects **managed
//! mode** (signed snapshots, `eachform_runtime::managed`). The two are exclusive.
//!
//! | Variable                          | Meaning                                                    |
//! | --------------------------------- | ---------------------------------------------------------- |
//! | `EACHFORM_LOCAL_CONFIG`           | Config file when `--config` is not given                   |
//! | `EACHFORM_RUNTIME_LISTEN`         | Listen address when `--listen` is not given (`127.0.0.1:7171`) |
//! | `EACHFORM_RUNTIME_KEYS`           | Signing keys, `id:hexsecret[,id:hexsecret]` (required)     |
//! | `EACHFORM_RUNTIME_LOG`            | `error`, `warn`, `info` (default), `debug` or `trace`      |
//! | `EACHFORM_RUNTIME_LOG_FORMAT`     | `text` (default) or `json`                                 |
//! | `EACHFORM_RUNTIME_ALLOWED_HOSTS`  | Extra `Host` names health accepts, comma-separated         |
//! | `EACHFORM_POLICY_FILE`            | `--policy-file`: the local kill switch (both modes)        |
//! | `EACHFORM_CONTROL_PLANE_URL`      | `--control-plane`                                          |
//! | `EACHFORM_ENVIRONMENT_ID`         | `--environment-id`                                         |
//! | `EACHFORM_RUNTIME_CREDENTIAL_FILE`| `--credential-file`                                        |
//! | `EACHFORM_TRUST_ROOT`             | `--trust-root`                                             |
//! | `EACHFORM_RUNTIME_CACHE_DIR`      | `--cache-dir`                                              |
//! | `EACHFORM_POLL_INTERVAL`          | `--poll-interval` in seconds (default 30)                  |
//! | `EACHFORM_CONTROL_PLANE_CA_FILE`  | `--ca-file`                                                |
//! | `EACHFORM_ALLOW_PLAIN_HTTP`       | `1`: `--allow-plain-http`                                  |
//!
//! Local mode: `serve` refuses to start on an invalid configuration. `SIGHUP` reloads the
//! configuration; a failed reload, or one that does not finish within 60 s, makes the
//! installation state unknown (guard requests answer 503) until a reload succeeds. A
//! configuration whose generation is lower than one already activated (or equal with different
//! content) is refused and the active state kept.
//!
//! Managed mode: `serve` restores the cached state (re-verified), then polls the control plane;
//! it starts in state `unknown` (guards `unavailable` `state_unknown`) when nothing valid is
//! cached, and refuses to start only on invalid settings or an unsafe cache directory.
//!
//! Both modes: the kill switch file is re-read every 2 s when it changes. `SIGTERM`/`SIGINT` stop
//! accepting and drain in-flight requests.
//!
//! The hidden [`PROBE_SUBCOMMAND`] runs the sandbox's compile-budget probe: the runtime starts
//! this binary as a resource-limited child to find out whether an untrusted module compiles
//! within budget (see `eachform_runtime::sandbox::compile_probe_main`).

use std::ffi::{OsStr, OsString};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::ExitCode;
use std::str::FromStr;
use std::time::Duration;

use eachform_runtime::api::{self, ApiOptions, Keys, Runtime};
use eachform_runtime::managed::{ManagedConfig, Syncer};
use eachform_runtime::sandbox::{
    EngineConfig, PROBE_SUBCOMMAND, SandboxEngine, compile_probe_main,
};
use tracing::level_filters::LevelFilter;
use tracing::{error, info, warn};

const CONFIG_ENV: &str = "EACHFORM_LOCAL_CONFIG";
const LISTEN_ENV: &str = "EACHFORM_RUNTIME_LISTEN";
const LOG_ENV: &str = "EACHFORM_RUNTIME_LOG";
const LOG_FORMAT_ENV: &str = "EACHFORM_RUNTIME_LOG_FORMAT";
const ALLOWED_HOSTS_ENV: &str = "EACHFORM_RUNTIME_ALLOWED_HOSTS";
const POLICY_ENV: &str = "EACHFORM_POLICY_FILE";
const CONTROL_PLANE_ENV: &str = "EACHFORM_CONTROL_PLANE_URL";
const ENVIRONMENT_ENV: &str = "EACHFORM_ENVIRONMENT_ID";
const CREDENTIAL_ENV: &str = "EACHFORM_RUNTIME_CREDENTIAL_FILE";
const TRUST_ROOT_ENV: &str = "EACHFORM_TRUST_ROOT";
const CACHE_DIR_ENV: &str = "EACHFORM_RUNTIME_CACHE_DIR";
const POLL_INTERVAL_ENV: &str = "EACHFORM_POLL_INTERVAL";
const CA_FILE_ENV: &str = "EACHFORM_CONTROL_PLANE_CA_FILE";
const ALLOW_PLAIN_HTTP_ENV: &str = "EACHFORM_ALLOW_PLAIN_HTTP";
/// How often the kill switch file is checked for changes.
const POLICY_POLL: Duration = Duration::from_secs(2);
/// Blocking threads beyond the evaluation slots (configuration reloads, module compiles).
const SPARE_BLOCKING_THREADS: usize = 4;
const USAGE: &str =
    "usage: eachform-runtime serve [--config <adaptive.local.json>] [--listen <addr:port>] [--policy-file <path>]
       eachform-runtime serve --control-plane <url> --environment-id <uuid> --credential-file <path>
                              --trust-root <path> --cache-dir <dir> [--policy-file <path>]
                              [--poll-interval <s>] [--ca-file <pem>] [--allow-plain-http] [--listen <addr:port>]
       eachform-runtime healthcheck [--listen <addr:port>]
       eachform-runtime version";

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    match command.as_deref().and_then(OsStr::to_str) {
        Some(PROBE_SUBCOMMAND) => compile_probe_main(args),
        Some("serve") => match Flags::parse(args) {
            Ok(flags) => serve(flags),
            Err(message) => usage_error(&message),
        },
        Some("healthcheck") => match Flags::parse(args) {
            Ok(flags) => healthcheck(&flags),
            Err(message) => usage_error(&message),
        },
        Some("version" | "--version") => {
            print_version();
            ExitCode::SUCCESS
        }
        _ => usage_error("missing or unknown command"),
    }
}

#[allow(clippy::print_stdout, reason = "CLI output")]
fn print_version() {
    println!(
        "eachform-runtime {} (protocol {})",
        env!("CARGO_PKG_VERSION"),
        eachform_runtime::supported_protocol_version()
    );
}

#[allow(clippy::print_stderr, reason = "CLI output before logging is set up")]
fn usage_error(message: &str) -> ExitCode {
    eprintln!("eachform-runtime: {message}\n{USAGE}");
    ExitCode::from(2)
}

/// Command-line flags, with their environment fallbacks.
#[derive(Debug, Default)]
struct Flags {
    config: Option<PathBuf>,
    listen: String,
    policy_file: Option<PathBuf>,
    control_plane: Option<String>,
    environment_id: Option<String>,
    credential_file: Option<PathBuf>,
    trust_root: Option<PathBuf>,
    cache_dir: Option<PathBuf>,
    poll_interval: Option<String>,
    ca_file: Option<PathBuf>,
    allow_plain_http: bool,
}

impl Flags {
    fn parse(args: impl Iterator<Item = OsString>) -> Result<Self, String> {
        let path = |name: &str| std::env::var_os(name).map(PathBuf::from);
        let text = |name: &str| std::env::var(name).ok();
        let mut flags = Self {
            config: path(CONFIG_ENV),
            listen: text(LISTEN_ENV).unwrap_or_else(|| api::DEFAULT_LISTEN.into()),
            policy_file: path(POLICY_ENV),
            control_plane: text(CONTROL_PLANE_ENV),
            environment_id: text(ENVIRONMENT_ENV),
            credential_file: path(CREDENTIAL_ENV),
            trust_root: path(TRUST_ROOT_ENV),
            cache_dir: path(CACHE_DIR_ENV),
            poll_interval: text(POLL_INTERVAL_ENV),
            ca_file: path(CA_FILE_ENV),
            allow_plain_http: text(ALLOW_PLAIN_HTTP_ENV).as_deref() == Some("1"),
        };
        let mut args = args;
        while let Some(flag) = args.next() {
            if flag.to_str() == Some("--allow-plain-http") {
                flags.allow_plain_http = true;
                continue;
            }
            let value = args
                .next()
                .ok_or_else(|| format!("{} needs a value", flag.to_string_lossy()))?;
            let utf8 = |value: OsString| {
                value
                    .into_string()
                    .map_err(|_| format!("{} is not UTF-8", flag.to_string_lossy()))
            };
            match flag.to_str() {
                Some("--config") => flags.config = Some(PathBuf::from(value)),
                Some("--listen") => flags.listen = utf8(value)?,
                Some("--policy-file") => flags.policy_file = Some(PathBuf::from(value)),
                Some("--control-plane") => flags.control_plane = Some(utf8(value)?),
                Some("--environment-id") => flags.environment_id = Some(utf8(value)?),
                Some("--credential-file") => flags.credential_file = Some(PathBuf::from(value)),
                Some("--trust-root") => flags.trust_root = Some(PathBuf::from(value)),
                Some("--cache-dir") => flags.cache_dir = Some(PathBuf::from(value)),
                Some("--poll-interval") => flags.poll_interval = Some(utf8(value)?),
                Some("--ca-file") => flags.ca_file = Some(PathBuf::from(value)),
                _ => return Err(format!("unknown flag {}", flag.to_string_lossy())),
            }
        }
        Ok(flags)
    }

    /// The managed-mode settings, when `--control-plane` is set.
    fn managed(&self) -> Result<Option<ManagedConfig>, String> {
        let Some(control_plane) = &self.control_plane else {
            return Ok(None);
        };
        if self.config.is_some() {
            return Err(format!(
                "--config (or {CONFIG_ENV}) and --control-plane are exclusive: local or managed mode"
            ));
        }
        let required = |value: Option<&PathBuf>, flag: &str| {
            value
                .cloned()
                .ok_or_else(|| format!("managed mode needs {flag}"))
        };
        let mut config = ManagedConfig::new(
            control_plane.clone(),
            self.environment_id
                .clone()
                .ok_or("managed mode needs --environment-id")?,
            required(self.credential_file.as_ref(), "--credential-file")?,
            required(self.trust_root.as_ref(), "--trust-root")?,
            required(self.cache_dir.as_ref(), "--cache-dir")?,
        );
        if let Some(seconds) = &self.poll_interval {
            let seconds: u64 = seconds
                .parse()
                .ok()
                .filter(|seconds| (1..=3600).contains(seconds))
                .ok_or("--poll-interval must be 1 to 3600 seconds")?;
            config.poll_interval = Duration::from_secs(seconds);
        }
        config.allow_plain_http = self.allow_plain_http;
        config.ca_file.clone_from(&self.ca_file);
        Ok(Some(config))
    }
}

fn init_logging() {
    let level = std::env::var(LOG_ENV)
        .ok()
        .and_then(|level| LevelFilter::from_str(&level).ok())
        .unwrap_or(LevelFilter::INFO);
    let builder = tracing_subscriber::fmt()
        .with_max_level(level)
        .with_writer(std::io::stderr)
        .with_target(false);
    if std::env::var(LOG_FORMAT_ENV).as_deref() == Ok("json") {
        builder.json().flatten_event(true).init();
    } else {
        builder.init();
    }
}

fn serve(flags: Flags) -> ExitCode {
    init_logging();
    let managed = match flags.managed() {
        Ok(managed) => managed,
        Err(message) => {
            error!(%message, "invalid managed-mode settings");
            return ExitCode::FAILURE;
        }
    };
    if managed.is_none() && flags.config.is_none() {
        error!(
            "no configuration: pass --config <adaptive.local.json> (or set {CONFIG_ENV}) for local mode, or --control-plane for managed mode"
        );
        return ExitCode::FAILURE;
    }
    let address: SocketAddr = match flags.listen.parse() {
        Ok(address) => address,
        Err(_) => {
            error!(listen = %flags.listen, "listen address must be <ip>:<port>");
            return ExitCode::FAILURE;
        }
    };
    // Never logged: the error names the key id at most.
    let keys = match std::env::var(eachform_protocol::signing::RUNTIME_KEYS_ENV) {
        Ok(spec) => Keys::parse(&spec),
        Err(_) => Keys::parse(""),
    };
    let keys = match keys {
        Ok(keys) => keys,
        Err(error) => {
            error!(%error, "invalid signing keys");
            return ExitCode::FAILURE;
        }
    };
    let engine = match SandboxEngine::new(EngineConfig::default()) {
        Ok(engine) => engine,
        Err(error) => {
            error!(%error, "sandbox engine failed to start");
            return ExitCode::FAILURE;
        }
    };
    let allowed_hosts = std::env::var(ALLOWED_HOSTS_ENV).unwrap_or_default();
    let allowed_hosts = match api::parse_allowed_hosts(&allowed_hosts) {
        Ok(hosts) => hosts,
        Err(message) => {
            error!(%message, "invalid {ALLOWED_HOSTS_ENV}");
            return ExitCode::FAILURE;
        }
    };
    let options = ApiOptions {
        allowed_hosts,
        ..ApiOptions::default()
    };
    let tokio = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .max_blocking_threads(options.max_inflight_evaluations + SPARE_BLOCKING_THREADS)
        .thread_name("runtime-api")
        .build();
    let tokio = match tokio {
        Ok(tokio) => tokio,
        Err(error) => {
            error!(%error, "cannot start the async runtime");
            return ExitCode::FAILURE;
        }
    };
    let result = tokio.block_on(async move {
        let (runtime, syncer) = match managed {
            Some(config) => {
                let runtime = Runtime::start_managed(
                    keys,
                    engine,
                    options,
                    eachform_runtime::clock::system(),
                );
                if let Some(policy) = &flags.policy_file {
                    runtime.set_kill_switch_file(policy);
                }
                info!(
                    control_plane = %config.control_plane,
                    environment = %config.environment_id,
                    cache_dir = %config.cache_dir.display(),
                    "managed mode: restoring the cached state"
                );
                match Syncer::start(runtime.clone(), config).await {
                    Ok(syncer) => (runtime, Some(syncer)),
                    Err(error) => {
                        error!(%error, "managed mode cannot start");
                        return Err(std::io::Error::other("managed mode cannot start"));
                    }
                }
            }
            None => {
                let Some(config) = flags.config.clone() else {
                    return Err(std::io::Error::other("no configuration"));
                };
                info!(config = %config.display(), "loading installations");
                let loaded = tokio::task::spawn_blocking(move || {
                    Runtime::start(&config, keys, engine, options)
                })
                .await
                .map_err(std::io::Error::other)?;
                let runtime = match loaded {
                    Ok(runtime) => runtime,
                    Err(error) => {
                        error!(%error, "invalid configuration; refusing to start");
                        return Err(std::io::Error::other("invalid configuration"));
                    }
                };
                if let Some(installations) = runtime.installations() {
                    info!(
                        app_id = installations.app_id(),
                        environment = installations.environment(),
                        generation = installations.generation(),
                        "installations loaded"
                    );
                }
                if let Some(policy) = &flags.policy_file {
                    runtime.set_kill_switch_file(policy);
                }
                tokio::spawn(reload_on_hangup(runtime.clone()));
                (runtime, None)
            }
        };
        let listener = tokio::net::TcpListener::bind(address).await?;
        let (stop, stopped) = tokio::sync::watch::channel(false);
        if flags.policy_file.is_some() {
            tokio::spawn(watch_kill_switch(runtime.clone(), syncer.clone()));
        }
        if let Some(syncer) = syncer {
            tokio::spawn(syncer.run(stopped));
        }
        let served = api::serve(runtime, listener, shutdown_signal()).await;
        let _ = stop.send(true);
        served
    });
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            error!(%error, "server failed");
            ExitCode::FAILURE
        }
    }
}

/// Re-reads the kill switch file when it changes; in managed mode a change is acknowledged.
async fn watch_kill_switch(runtime: Runtime, syncer: Option<Syncer>) {
    let mut interval = tokio::time::interval(POLICY_POLL);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        interval.tick().await;
        if runtime.poll_kill_switch()
            && let Some(syncer) = &syncer
        {
            syncer.spawn_ack();
        }
    }
}

/// Resolves on SIGTERM or SIGINT (Ctrl-C elsewhere).
async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        match (
            signal(SignalKind::terminate()),
            signal(SignalKind::interrupt()),
        ) {
            (Ok(mut term), Ok(mut int)) => {
                tokio::select! {
                    _ = term.recv() => info!("SIGTERM received"),
                    _ = int.recv() => info!("SIGINT received"),
                }
            }
            _ => {
                warn!("cannot install signal handlers; stopping on Ctrl-C only");
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Reloads the configuration on every SIGHUP.
async fn reload_on_hangup(runtime: Runtime) {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let Ok(mut hangup) = signal(SignalKind::hangup()) else {
            warn!("cannot install the SIGHUP handler; reload is unavailable");
            return;
        };
        let timeout = runtime.options().reload_timeout;
        while hangup.recv().await.is_some() {
            info!("SIGHUP received: reloading installations");
            // Logs its own outcome. A reload that hangs (e.g. on a stalled filesystem) makes the
            // state unknown after `reload_timeout`, so later SIGHUPs are not stuck behind it.
            let _ = runtime.reload_with_timeout(timeout).await;
        }
    }
    #[cfg(not(unix))]
    drop(runtime);
}

/// Exits 0 if `GET /v1/health` on the listen address answers 200 with a known installation
/// state. For container health checks (the image has no shell or curl).
#[allow(clippy::print_stderr, reason = "health check diagnostics")]
fn healthcheck(flags: &Flags) -> ExitCode {
    match probe_health(&flags.listen) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("unhealthy: {message}");
            ExitCode::FAILURE
        }
    }
}

fn probe_health(listen: &str) -> Result<(), String> {
    const TIMEOUT: Duration = Duration::from_secs(2);
    let mut address = listen
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .next()
        .ok_or("no address")?;
    // A wildcard listen address is reachable on loopback.
    if address.ip().is_unspecified() {
        address.set_ip(if address.is_ipv4() {
            std::net::Ipv4Addr::LOCALHOST.into()
        } else {
            std::net::Ipv6Addr::LOCALHOST.into()
        });
    }
    let mut stream = TcpStream::connect_timeout(&address, TIMEOUT).map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(TIMEOUT))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(TIMEOUT))
        .map_err(|e| e.to_string())?;
    stream
        .write_all(b"GET /v1/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        .map_err(|e| e.to_string())?;
    let mut response = Vec::new();
    stream
        .take(8192)
        .read_to_end(&mut response)
        .map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&response);
    if !text.starts_with("HTTP/1.1 200") {
        return Err("health endpoint did not answer 200".into());
    }
    if !text.contains(r#""installationState":"known""#) {
        return Err("installation state is not known".into());
    }
    Ok(())
}
