//! Exchanges host-attested tenant identity for a single-use Studio session.

use laravel::db;
use laravel::str::{self, Uuid};
use laravel::time::{Dates, Timestamp, ToSpan};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::actions::access::{Member, Trace};
use crate::actions::audit;
use crate::models::{Ability, Credential, ExternalTenant};
use crate::support::digest;
use crate::support::errors::{OrNotFound, RegistryError};

const SESSION_PREFIX: &str = "adp_ss_";
const SESSION_RANDOM_LENGTH: usize = 44;
const SESSION_SECONDS: i64 = 60;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Exchange {
    tenant_external_id: String,
    actor_id: String,
    role: String,
    nonce: String,
    audience: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IssuedSession {
    token: String,
    expires_at: Timestamp,
}

/// A current tenant admin scoped to one organization, application and environment.
#[derive(Debug)]
pub struct Principal {
    pub organization_id: Uuid,
    pub application_id: Uuid,
    pub environment_id: Uuid,
    pub tenant_id: Uuid,
    pub tenant_external_id: String,
    pub actor_id: String,
    pub(crate) app_slug: String,
    pub(crate) contract_digest: Option<String>,
}

pub(crate) async fn exchange(broker: &Credential, claims: &Exchange) -> laravel::Result<IssuedSession> {
    if claims.role != "admin" || claims.audience != "studio" {
        return Err(RegistryError::Forbidden("The delegation does not authorize Studio.").into());
    }
    if !ExternalTenant::is_valid_external_id(&claims.tenant_external_id)
        || !ExternalTenant::is_valid_external_id(&claims.actor_id)
        || !(16..=128).contains(&claims.nonce.len())
        || !claims
            .nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(RegistryError::invalid("Invalid tenant, actor or nonce."));
    }

    let broker_id = broker.id;
    let nonce_hash = digest::secret_hash(&claims.nonce);
    let token = format!("{SESSION_PREFIX}{}", str::random(SESSION_RANDOM_LENGTH));
    let token_hash = digest::secret_hash(&token);

    let expires_at = db::transaction(async |_| {
        let binding = db::query!(
            r#"SELECT c.revoked_at, c.expires_at AS broker_expires_at, c.organization_id,
                      c.environment_id, e.application_id, t.id AS tenant_id
                 FROM credentials c
                 JOIN environments e ON e.id = c.environment_id
                 JOIN applications a ON a.id = e.application_id AND a.organization_id = c.organization_id
                 JOIN external_tenants t ON t.environment_id = e.id
                WHERE c.id = {broker_id} AND c.kind = 'studio_broker'
                  AND c.scopes @> '["studio:exchange"]'::jsonb
                  AND t.external_id = {claims.tenant_external_id} AND t.studio_enabled
                  FOR SHARE OF c, t"#
        )
        .select_one()
        .await?
        .ok_or(RegistryError::Forbidden("The tenant is not eligible for Studio."))?;

        let now = laravel::now();
        require_live_broker(
            binding.try_get("revoked_at")?,
            binding.try_get("broker_expires_at")?,
            now.timestamp(),
        )?;
        let issued_at = now.timestamp();
        let expires_at = now.plus(SESSION_SECONDS.seconds()).timestamp();
        let organization_id: Uuid = binding.try_get("organization_id")?;
        let application_id: Uuid = binding.try_get("application_id")?;
        let environment_id: Uuid = binding.try_get("environment_id")?;
        let tenant_id: Uuid = binding.try_get("tenant_id")?;

        // The retained session row records the nonce even after expiration or revocation.
        let inserted = db::query!(
            "INSERT INTO studio_sessions
                (token_hash, nonce_hash, broker_id, organization_id, application_id, environment_id,
                 tenant_id, actor_id, audience, scope, issued_at, expires_at)
             VALUES ({token_hash}, {nonce_hash}, {broker_id}, {organization_id}, {application_id}, {environment_id},
                     {tenant_id}, {claims.actor_id}, 'studio', 'studio:access', {issued_at}, {expires_at})
             ON CONFLICT (broker_id, nonce_hash) DO NOTHING RETURNING token_hash"
        )
        .insert_returning()
        .await?;
        if inserted.is_none() {
            return Err(RegistryError::conflict(
                "The Studio exchange nonce has already been used.",
            ));
        }

        Ok(expires_at)
    })
    .await?;

    Ok(IssuedSession { token, expires_at })
}

pub async fn consume(token: &str) -> laravel::Result<Principal> {
    if !token.strip_prefix(SESSION_PREFIX).is_some_and(|secret| {
        secret.len() == SESSION_RANDOM_LENGTH && secret.bytes().all(|b| b.is_ascii_alphanumeric())
    }) {
        return Err(RegistryError::Unauthenticated.into());
    }
    let hash = digest::secret_hash(token);

    db::transaction(async |_| {
        let binding = db::query!(
            r#"SELECT s.organization_id, s.application_id, s.environment_id, s.tenant_id, s.actor_id,
                      c.revoked_at, c.expires_at AS broker_expires_at, t.external_id AS tenant_external_id,
                      a.slug AS app_slug, cs.digest AS contract_digest
                 FROM studio_sessions s
                 JOIN credentials c ON c.id = s.broker_id AND c.organization_id = s.organization_id
                                   AND c.environment_id = s.environment_id
                 JOIN environments e ON e.id = s.environment_id AND e.application_id = s.application_id
                 JOIN applications a ON a.id = s.application_id AND a.organization_id = s.organization_id
                 JOIN external_tenants t ON t.id = s.tenant_id AND t.environment_id = s.environment_id
                 LEFT JOIN contract_snapshots cs ON cs.id = e.active_contract_id AND cs.environment_id = e.id
                WHERE s.token_hash = {hash} AND s.audience = 'studio' AND s.scope = 'studio:access'
                  AND s.consumed_at IS NULL AND s.revoked_at IS NULL AND t.studio_enabled
                  AND c.kind = 'studio_broker' AND c.scopes @> '["studio:exchange"]'::jsonb
                  FOR SHARE OF c, t"#
        )
        .select_one()
        .await?
        .ok_or(RegistryError::Unauthenticated)?;

        let now = laravel::now().timestamp();
        require_live_broker(
            binding.try_get("revoked_at")?,
            binding.try_get("broker_expires_at")?,
            now,
        )?;
        let consumed = db::query!(
            "UPDATE studio_sessions SET consumed_at = {now}
              WHERE token_hash = {hash} AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > {now}"
        )
        .update()
        .await?;
        if consumed != 1 {
            return Err(RegistryError::Unauthenticated.into());
        }

        Ok(Principal {
            organization_id: binding.try_get("organization_id")?,
            application_id: binding.try_get("application_id")?,
            environment_id: binding.try_get("environment_id")?,
            tenant_id: binding.try_get("tenant_id")?,
            tenant_external_id: binding.try_get("tenant_external_id")?,
            actor_id: binding.try_get("actor_id")?,
            app_slug: binding.try_get("app_slug")?,
            contract_digest: binding.try_get("contract_digest")?,
        })
    })
    .await
}

/// Provider owners explicitly opt a mapped tenant in or out of Studio.
pub async fn set_eligibility(
    member: &Member,
    trace: &Trace,
    app: &str,
    environment: &str,
    tenant_external_id: &str,
    enabled: bool,
) -> laravel::Result<()> {
    member.authorize(Ability::ManageEnvironments)?;
    let (application, environment) = member.environment(app, environment).await?;
    let environment_id = environment.id;

    db::transaction(async |_| {
        let tenant = db::query!(
            "SELECT id, studio_enabled FROM external_tenants
              WHERE environment_id = {environment_id} AND external_id = {tenant_external_id}
              FOR UPDATE"
        )
        .select_one()
        .await?
        .or_not_found()?;
        if tenant.try_get::<bool>("studio_enabled")? == enabled {
            return Ok(());
        }

        let tenant_id: Uuid = tenant.try_get("id")?;
        let now = laravel::now().timestamp();
        db::query!("UPDATE external_tenants SET studio_enabled = {enabled}, updated_at = {now} WHERE id = {tenant_id}")
            .update()
            .await?;
        if !enabled {
            db::query!(
                "UPDATE studio_sessions SET revoked_at = {now}
                  WHERE tenant_id = {tenant_id} AND revoked_at IS NULL AND consumed_at IS NULL AND expires_at > {now}"
            )
            .update()
            .await?;
        }

        audit::record(
            &member.actor(),
            trace,
            audit::Change {
                action: "tenant.studio_eligibility_changed",
                subject_type: "external_tenant",
                subject_id: tenant_id.to_string(),
                organization_id: Some(member.organization_id),
                application_id: Some(application.id),
                environment_id: Some(environment_id),
                current: Some(json!({ "studioEnabled": enabled })),
                ..Default::default()
            },
        )
        .await?;
        Ok(())
    })
    .await
}

fn require_live_broker(
    revoked_at: Option<Timestamp>,
    expires_at: Option<Timestamp>,
    now: Timestamp,
) -> laravel::Result<()> {
    if revoked_at.is_some() || expires_at.is_some_and(|expires_at| expires_at <= now) {
        return Err(RegistryError::Unauthenticated.into());
    }
    Ok(())
}
