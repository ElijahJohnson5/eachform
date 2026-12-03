//! The platform build-worker credential's lifecycle for operators (security review P3X-11).
//! Every change is audited with the operator's name; the token is printed once, on stdout.

use laravel::console::{Console, command};

use crate::actions::access::{Actor, Trace};
use crate::actions::credentials::{self, Issued};

/// Issue a platform build-worker credential and print its token once (stdout).
#[command("build-worker:issue")]
pub async fn issue(
    /// Who is issuing it, for the audit log.
    #[arg(long)]
    operator: String,
    /// A name for the credential, such as the worker pool it is for.
    #[arg(long)]
    name: String,
    /// Days until it expires (default 30, at most 90).
    #[arg(long)]
    days: Option<i64>,
    console: &mut Console,
) -> laravel::Result<u8> {
    let Some(operator) = operator_of(&operator, console) else {
        return Ok(2);
    };
    let issued = credentials::issue_build_worker_for(&operator, &Trace::new(), &name, days).await?;
    show(console, &issued);
    Ok(0)
}

/// Issue a new build-worker credential and revoke every other live one with the same name.
/// To roll workers over without a gap, `build-worker:issue` a new one, deploy it, then
/// `build-worker:revoke` the old one instead.
#[command("build-worker:rotate")]
pub async fn rotate(
    /// Who is rotating it, for the audit log.
    #[arg(long)]
    operator: String,
    /// The credential's name.
    #[arg(long)]
    name: String,
    /// Days until the new credential expires (default 30, at most 90).
    #[arg(long)]
    days: Option<i64>,
    console: &mut Console,
) -> laravel::Result<u8> {
    let Some(operator) = operator_of(&operator, console) else {
        return Ok(2);
    };
    let trace = Trace::new();
    let issued = credentials::issue_build_worker_for(&operator, &trace, &name, days).await?;
    let previous = credentials::build_workers()
        .await?
        .into_iter()
        .filter(|c| c.name == issued.credential.name && c.id != issued.credential.id && c.revoked_at.is_none());
    for credential in previous {
        credentials::revoke_build_worker(&operator, &trace, &credential.id.to_string()).await?;
        console.info(format!("Revoked {} ({}).", credential.id, credential.prefix));
    }
    show(console, &issued);
    Ok(0)
}

/// List the platform build-worker credentials (never their tokens).
#[command("build-worker:list")]
pub async fn list(console: &mut Console) -> laravel::Result<()> {
    let rows: Vec<[String; 6]> = credentials::build_workers()
        .await?
        .into_iter()
        .map(|c| {
            let state = if c.revoked_at.is_some() {
                "revoked"
            } else if c.is_usable() {
                "active"
            } else {
                "expired"
            };
            let time = |t: Option<laravel::time::Timestamp>| t.map_or_else(|| "-".to_owned(), |t| t.to_string());
            [
                c.id.to_string(),
                c.name.clone(),
                c.prefix.clone(),
                state.to_owned(),
                time(c.expires_at),
                time(c.last_used_at),
            ]
        })
        .collect();
    console.table(["Id", "Name", "Prefix", "State", "Expires", "Last used"], rows);
    Ok(())
}

/// Revoke a platform build-worker credential by id or token prefix.
#[command("build-worker:revoke")]
pub async fn revoke(
    /// The credential's id, or its token prefix (`adp_b_…`, as `build-worker:list` shows).
    credential: String,
    /// Who is revoking it, for the audit log.
    #[arg(long)]
    operator: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    let Some(operator) = operator_of(&operator, console) else {
        return Ok(2);
    };
    let revoked = credentials::revoke_build_worker(&operator, &Trace::new(), &credential).await?;
    console.success(format!("Revoked {} ({}).", revoked.id, revoked.prefix));
    Ok(0)
}

fn operator_of(name: &str, console: &mut Console) -> Option<Actor> {
    let valid =
        !name.is_empty() && name.len() <= 64 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._@-".contains(&b));
    if valid {
        Some(Actor::operator(name))
    } else {
        console.error("--operator must be 1-64 letters, digits, `.`, `_`, `@` or `-`.");
        None
    }
}

fn show(console: &mut Console, issued: &Issued) {
    let credential = &issued.credential;
    let expires = credential
        .expires_at
        .map_or_else(|| "never".to_owned(), |t| t.to_string());
    console.info(format!(
        "Issued build-worker credential {} ({}), expires {expires}. The token is shown once:",
        credential.id, credential.prefix
    ));
    console.line(&issued.token);
}
