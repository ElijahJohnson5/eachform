//! The Console's two guard hooks (D4): `publication.approve`, before a provider approves a
//! tenant's publication request, and `installation.install`, before a provider installs or
//! changes a feature for a tenant. Nothing else is guarded: suspending, turning off, rolling
//! back, the kill switch, members, invitations and credentials never wait for a guard, so a
//! broken Console feature can always be removed.
//!
//! Each check runs inside the write's own transaction, after the Console's own checks and
//! before anything is written, with the member's trusted context (their organization is the
//! tenant). Only an allowed decision lets the write go on:
//!
//! - **denied**: `422`, with the guards' reasons in plain words for the operator;
//! - **no valid decision** (the runtime is down, slow or answers badly): `503`, unless the
//!   verified installation index proves the organization has no guard on the hook (the SDK's
//!   outage bypass, ADR-0026), which allows it.
//!
//! With a guard fleet (`EACHFORM_CONSOLE_GUARD_FLEET`, ADR-0021), the first member evaluates
//! instead, its outage is never bypassed, and the receipt of its allowed decision is verified
//! and stored with the write (`console_guard_receipts`); an allowed decision without a
//! verifiable receipt blocks like an unavailable one. With Console features off (or unset), no
//! guard runs: the break-glass.

use eachform_server::{GuardBlocked, GuardCall, GuardDecision, GuardReceipt};
use laravel::errors::Status;
use laravel::model::create;
use serde_json::{Value, json};

use crate::actions::access::{Member, Trace};
use crate::actions::installations::Target;
use crate::config::console_features::ConsoleFeatures;
use crate::eachform::{context, host};
use crate::models::{Artifact, ConsoleGuardReceipt};
use crate::support::digest;
use crate::support::names::Names;

pub const APPROVE: &str = "publication.approve";
pub const INSTALL: &str = "installation.install";

const UNAVAILABLE: &str =
    "The rules for this operation could not be checked, so it was not carried out. Try again later.";

/// A guarded write that must not happen. The API answers `{"message", "code", "details"}`
/// (`details`: the hook, the guards' `reasons` and the `traceId`); the Console's pages show the
/// message where the operator acted.
#[derive(Debug, thiserror::Error, Status)]
pub enum GuardRefused {
    /// A guard denied it.
    #[error("{}", .0.message)]
    #[status(422)]
    Denied(Problem),
    /// No valid decision: blocked like a denial.
    #[error("{}", .0.message)]
    #[status(503)]
    Unavailable(Problem),
}

#[derive(Debug, Clone)]
pub struct Problem {
    pub code: String,
    pub message: String,
    pub details: Value,
}

impl GuardRefused {
    pub const fn problem(&self) -> &Problem {
        match self {
            Self::Denied(problem) | Self::Unavailable(problem) => problem,
        }
    }

    fn blocked(blocked: &GuardBlocked) -> Self {
        let problem = Problem {
            code: blocked.code.clone(),
            message: blocked.detail(),
            details: json!({
                "hook": blocked.hook,
                "reasons": blocked.block_reasons(),
                "traceId": blocked.decision.trace_id(),
            }),
        };
        if blocked.is_denied() {
            Self::Denied(problem)
        } else {
            Self::Unavailable(problem)
        }
    }

    fn unavailable(hook: &str, trace: &Trace) -> laravel::Error {
        Self::Unavailable(Problem {
            code: "guard_unavailable".to_owned(),
            message: UNAVAILABLE.to_owned(),
            details: json!({ "hook": hook, "reasons": [], "traceId": trace.as_str() }),
        })
        .into()
    }
}

/// What a guarded write is about, for the receipt: the publication request, or
/// `<tenant>/<feature>`.
#[derive(Debug)]
pub struct Guarded<'a> {
    pub hook: &'static str,
    pub input: Value,
    pub subject: String,
    pub trace: &'a Trace,
}

/// The `installation.install` input: what the provider is about to install for a tenant.
pub(crate) fn install<'a>(trace: &'a Trace, target: &Target, artifact: &Artifact, grants: &Names) -> Guarded<'a> {
    Guarded {
        hook: INSTALL,
        input: json!({
            "app": target.application.slug,
            "environment": target.environment.name,
            "tenant": target.tenant.external_id,
            "feature": target.feature.slug,
            "version": artifact.version,
            "grants": grants,
        }),
        subject: format!("{}/{}", target.tenant.external_id, target.feature.slug),
        trace,
    }
}

/// Evaluates `guarded.hook` for `member`; `Ok` only for an allowed decision. Call it inside the
/// write's transaction, before the write.
pub async fn check(member: &Member, guarded: Guarded<'_>) -> laravel::Result<()> {
    if !laravel::config().section::<ConsoleFeatures>().is_on() {
        return Ok(());
    }
    let Guarded {
        hook,
        input,
        subject,
        trace,
    } = guarded;
    let Ok(host) = host::resolve().await else {
        tracing::error!(target: "eachform.console", hook, trace = trace.as_str(), "the Console's host SDK is unavailable; the write is blocked");
        return Err(GuardRefused::unavailable(hook, trace));
    };
    let fleet = host.server.guard_fleet_members();
    let member_name = fleet.first().map(String::as_str);
    let call = GuardCall {
        trace_id: Some(trace.as_str()),
        member: member_name,
        ..GuardCall::default()
    };
    let decision = match host
        .server
        .assert_allowed(hook, &input, &context::trusted(member), call)
        .await
    {
        Ok(decision) => decision,
        Err(blocked) => {
            tracing::warn!(target: "eachform.console", hook, code = %blocked.code, trace = blocked.decision.trace_id(), "guard blocked the write");
            return Err(GuardRefused::blocked(&blocked).into());
        }
    };
    let Some(fleet_member) = member_name else {
        return Ok(());
    };
    let receipt = match &decision {
        GuardDecision::Runtime {
            receipt: Some(receipt), ..
        } if host
            .server
            .open_guard_attestation(fleet_member, &receipt.token)
            .is_some() =>
        {
            receipt
        }
        _ => {
            tracing::error!(target: "eachform.console", hook, member = fleet_member, trace = trace.as_str(), "an allowed decision without a verifiable receipt; the write is blocked");
            return Err(GuardRefused::unavailable(hook, trace));
        }
    };
    store(member, hook, subject, trace, receipt).await
}

async fn store(
    member: &Member,
    hook: &str,
    subject: String,
    trace: &Trace,
    receipt: &GuardReceipt,
) -> laravel::Result<()> {
    create!(ConsoleGuardReceipt {
        receipt_sha256: digest::secret_hash(&receipt.token),
        organization_id: member.organization_id,
        user_id: member.user_id,
        hook,
        subject,
        member: receipt.member.clone(),
        trace_id: trace.as_str(),
        request_sha256: receipt.request_sha256.clone(),
        receipt: receipt.token.clone(),
    })
    .await?;
    Ok(())
}
