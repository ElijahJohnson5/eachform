//! `console:setup --studio` (DF-8b): what Studio inside the Console needs from this control
//! plane. A Studio broker for the Console's environment, minted once (its token is shown that
//! one time, like the runtime's), and Studio turned on for the tenants this run mapped. The
//! broker only exchanges for single-use Studio sessions of that environment; the relay that holds
//! it (`EACHFORM_CONSOLE_STUDIO_BROKER_TOKEN`) never sends it to a browser or a log.

use serde_json::Value;

use crate::actions::access::{Member, Trace};
use crate::actions::{credentials, studio};
use crate::models::{Credential, CredentialKind, Environment};

/// The broker's name, one per environment.
fn broker_name(environment: &Environment) -> String {
    format!("console studio broker ({})", environment.name)
}

/// The Studio broker's token when this run minted it (`None`: one exists and was kept).
pub async fn broker(
    member: &Member,
    trace: &Trace,
    environment: &Environment,
    rotate: bool,
) -> laravel::Result<Option<String>> {
    let name = broker_name(environment);
    let live = Credential::query()
        .filter(
            Credential::name.eq(name.as_str())
                & Credential::kind.eq(CredentialKind::StudioBroker)
                & Credential::environment_id.eq(environment.id)
                & Credential::revoked_at.is_null(),
        )
        .get()
        .await?;
    if !live.is_empty() && !rotate {
        return Ok(None);
    }
    for credential in live {
        credentials::revoke(member, trace, credential.id).await?;
    }
    let issued = credentials::issue_studio_broker(member, trace, environment, &name).await?;
    Ok(Some(issued.token))
}

/// Turns Studio on for every tenant in `mapped` (`[{ "tenantId": … }]`, as setup maps them).
pub async fn enable_tenants(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    mapped: &[Value],
) -> laravel::Result<usize> {
    let mut enabled = 0;
    for tenant in mapped {
        if let Some(external_id) = tenant["tenantId"].as_str() {
            studio::set_eligibility(member, trace, app, environment, external_id, true).await?;
            enabled += 1;
        }
    }
    Ok(enabled)
}
