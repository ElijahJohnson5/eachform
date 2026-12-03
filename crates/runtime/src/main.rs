//! `adaptive-runtime` binary.
//!
//! ```text
//! adaptive-runtime serve [--config <adaptive.local.json>] [--listen <addr:port>]
//! adaptive-runtime healthcheck [--listen <addr:port>]
//! adaptive-runtime version
//! ```
//!
//! | Variable                     | Meaning                                                    |
//! | ---------------------------- | ---------------------------------------------------------- |
//! | `ADAPTIVE_LOCAL_CONFIG`      | Config file when `--config` is not given                   |
//! | `ADAPTIVE_RUNTIME_LISTEN`    | Listen address when `--listen` is not given (`127.0.0.1:7171`) |
//! | `ADAPTIVE_RUNTIME_KEYS`      | Signing keys, `id:hexsecret[,id:hexsecret]` (required)     |
//! | `ADAPTIVE_RUNTIME_LOG`       | `error`, `warn`, `info` (default), `debug` or `trace`      |
//! | `ADAPTIVE_RUNTIME_LOG_FORMAT`| `text` (default) or `json`                                 |
//! | `ADAPTIVE_RUNTIME_ALLOWED_HOSTS` | Extra `Host` names health accepts, comma-separated     |
//!
//! `serve` refuses to start on an invalid configuration. `SIGHUP` reloads the configuration; a
//! failed reload, or one that does not finish within 60 s, makes the installation state unknown
//! (guard requests answer 503) until a reload succeeds. A configuration whose generation is lower
//! than one already activated (or equal with different content) is refused and the active state
//! kept. `SIGTERM`/`SIGINT` stop accepting and drain in-flight requests.
//!
//! The hidden [`PROBE_SUBCOMMAND`] runs the sandbox's compile-budget probe: the runtime starts
//! this binary as a resource-limited child to find out whether an untrusted module compiles
//! within budget (see `adaptive_runtime::sandbox::compile_probe_main`).

use std::ffi::{OsStr, OsString};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::ExitCode;
use std::str::FromStr;
use std::time::Duration;

use adaptive_runtime::api::{self, ApiOptions, Keys, Runtime};
use adaptive_runtime::sandbox::{
    EngineConfig, PROBE_SUBCOMMAND, SandboxEngine, compile_probe_main,
};
use tracing::level_filters::LevelFilter;
use tracing::{error, info, warn};

const CONFIG_ENV: &str = "ADAPTIVE_LOCAL_CONFIG";
const LISTEN_ENV: &str = "ADAPTIVE_RUNTIME_LISTEN";
const LOG_ENV: &str = "ADAPTIVE_RUNTIME_LOG";
const LOG_FORMAT_ENV: &str = "ADAPTIVE_RUNTIME_LOG_FORMAT";
const ALLOWED_HOSTS_ENV: &str = "ADAPTIVE_RUNTIME_ALLOWED_HOSTS";
/// Blocking threads beyond the evaluation slots (configuration reloads, module compiles).
const SPARE_BLOCKING_THREADS: usize = 4;
const USAGE: &str =
    "usage: adaptive-runtime serve [--config <adaptive.local.json>] [--listen <addr:port>]
       adaptive-runtime healthcheck [--listen <addr:port>]
       adaptive-runtime version";

fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    let command = args.next();
    match command.as_deref().and_then(OsStr::to_str) {
        Some(PROBE_SUBCOMMAND) => compile_probe_main(args),
        Some("serve") => match Flags::parse(args) {
            Ok(flags) => serve(&flags),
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
        "adaptive-runtime {} (protocol {})",
        env!("CARGO_PKG_VERSION"),
        adaptive_runtime::supported_protocol_version()
    );
}

#[allow(clippy::print_stderr, reason = "CLI output before logging is set up")]
fn usage_error(message: &str) -> ExitCode {
    eprintln!("adaptive-runtime: {message}\n{USAGE}");
    ExitCode::from(2)
}

/// `--config` and `--listen`, with their environment fallbacks.
struct Flags {
    config: Option<PathBuf>,
    listen: String,
}

impl Flags {
    fn parse(args: impl Iterator<Item = OsString>) -> Result<Self, String> {
        let mut config = std::env::var_os(CONFIG_ENV).map(PathBuf::from);
        let mut listen = std::env::var(LISTEN_ENV).unwrap_or_else(|_| api::DEFAULT_LISTEN.into());
        let mut args = args;
        while let Some(flag) = args.next() {
            let value = args
                .next()
                .ok_or_else(|| format!("{} needs a value", flag.to_string_lossy()))?;
            match flag.to_str() {
                Some("--config") => config = Some(PathBuf::from(value)),
                Some("--listen") => {
                    listen = value
                        .into_string()
                        .map_err(|_| "--listen is not UTF-8".to_owned())?;
                }
                _ => return Err(format!("unknown flag {}", flag.to_string_lossy())),
            }
        }
        Ok(Self { config, listen })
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

fn serve(flags: &Flags) -> ExitCode {
    init_logging();
    let Some(config) = &flags.config else {
        error!("no configuration: pass --config <adaptive.local.json> or set {CONFIG_ENV}");
        return ExitCode::FAILURE;
    };
    let address: SocketAddr = match flags.listen.parse() {
        Ok(address) => address,
        Err(_) => {
            error!(listen = %flags.listen, "listen address must be <ip>:<port>");
            return ExitCode::FAILURE;
        }
    };
    // Never logged: the error names the key id at most.
    let keys = match std::env::var(adaptive_protocol::signing::RUNTIME_KEYS_ENV) {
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
    info!(config = %config.display(), "loading installations");
    let runtime = match Runtime::start(config, keys, engine, options.clone()) {
        Ok(runtime) => runtime,
        Err(error) => {
            error!(%error, "invalid configuration; refusing to start");
            return ExitCode::FAILURE;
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
        let listener = tokio::net::TcpListener::bind(address).await?;
        let reloader = runtime.clone();
        tokio::spawn(reload_on_hangup(reloader));
        api::serve(runtime, listener, shutdown_signal()).await
    });
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            error!(%error, "server failed");
            ExitCode::FAILURE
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
