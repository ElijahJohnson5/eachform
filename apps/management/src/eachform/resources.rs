//! The Console's read-only resources: what a feature's panel may show, resolved from
//! management's own models for the signed-in member's organization only. Each is authorized
//! with the member's existing abilities (the ones the matching Console page needs), and every
//! lookup starts from the member's organization, so an app slug of another organization is
//! "not found" and the panel is dropped.

use eachform_server::{Authorization, BoxFuture, HostError, ResourceCall, ResourceHandler};
use laravel::str::Uuid;
use serde::Serialize;
use serde_json::{Value, json};

use crate::actions::access::Member;
use crate::actions::console_activity::{self, Filters};
use crate::actions::{console_reviews, drafts, environments, installations, members};
use crate::eachform::ConsoleSession;
use crate::eachform::schemas::{self, MAX_ITEMS};
use crate::models::{Ability, Artifact, Environment, HostApplication};

/// Activity entries a panel may read at once.
const ACTIVITY_ENTRIES: usize = 50;

/// One of the Console's list resources.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Apps,
    Environments,
    Features,
    Installations,
    Reviews,
    Activity,
    Members,
}

impl Kind {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Apps => "apps.list",
            Self::Environments => "environments.list",
            Self::Features => "features.list",
            Self::Installations => "installations.list",
            Self::Reviews => "reviews.list",
            Self::Activity => "activity.list",
            Self::Members => "members.list",
        }
    }

    pub const fn permission(self) -> &'static str {
        match self {
            Self::Apps => "apps.read",
            Self::Environments => "environments.read",
            Self::Features => "features.read",
            Self::Installations => "installations.read",
            Self::Reviews => "reviews.read",
            Self::Activity => "activity.read",
            Self::Members => "members.read",
        }
    }

    /// The ability the matching Console page needs.
    pub const fn ability(self) -> Ability {
        Ability::View
    }

    pub const fn description(self) -> &'static str {
        match self {
            Self::Apps => "The organization's applications, by slug.",
            Self::Environments => "One application's environments, with the last generation each was sent.",
            Self::Features => "One application's features: the provider's own and those its tenants made in Studio.",
            Self::Installations => {
                "Which features are installed for which tenants in one environment, at which version, on or off."
            }
            Self::Reviews => "One application's publication requests, the waiting ones first.",
            Self::Activity => "What tenants of one application published, restored and asked for lately, newest first.",
            Self::Members => "Who belongs to the organization, by name, with their role.",
        }
    }

    pub const fn meaning(self) -> &'static str {
        match self {
            Self::Apps => {
                "An application is a product the organization customizes with Eachform. Its slug names it in every other list."
            }
            Self::Environments => {
                "An environment is one deployment of an application, such as development or production. A test environment is for trying features out."
            }
            Self::Features => {
                "A feature is a customization the organization ships to its tenants. madeByTenant marks one a tenant made for itself in Studio."
            }
            Self::Installations => {
                "A tenant is one of the organization's own customers. state is off when someone turned the feature off for that tenant."
            }
            Self::Reviews => {
                "A publication request asks the provider to publish or restore a feature for a tenant. state says whether it waits, was approved or was refused."
            }
            Self::Activity => {
                "kind says what happened, in words such as published, installed, turned_off or refused. at is when."
            }
            Self::Members => "role is what the member may do in the Console: owner, engineer, publisher or viewer.",
        }
    }

    pub fn input(self) -> Value {
        match self {
            Self::Apps | Self::Members => schemas::nothing(),
            Self::Installations => schemas::app_environment(),
            Self::Environments | Self::Features | Self::Reviews | Self::Activity => schemas::app(),
        }
    }

    pub fn output(self) -> Value {
        match self {
            Self::Apps => schemas::apps(),
            Self::Environments => schemas::environments(),
            Self::Features => schemas::features(),
            Self::Installations => schemas::installations(),
            Self::Reviews => schemas::reviews(),
            Self::Activity => schemas::activity(),
            Self::Members => schemas::members(),
        }
    }
}

/// The SDK's handler for one [`Kind`].
#[derive(Debug, Clone, Copy)]
pub struct ConsoleResource(pub Kind);

impl ResourceHandler<ConsoleSession> for ConsoleResource {
    fn authorize<'a>(
        &'a self,
        call: &'a ResourceCall<'a, ConsoleSession>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>> {
        Box::pin(async move { Ok(Authorization::from(call.host.member.can(self.0.ability()))) })
    }

    fn resolve<'a>(
        &'a self,
        call: &'a ResourceCall<'a, ConsoleSession>,
    ) -> BoxFuture<'a, Result<Option<Value>, HostError>> {
        Box::pin(async move {
            read(self.0, &call.host.member, call.input)
                .await
                .map_err(|error| host_error(&error))
        })
    }
}

fn host_error(error: &laravel::Error) -> HostError {
    error.to_string().into()
}

/// The resource's value for `member`, or `None` when the input names nothing of theirs.
pub async fn read(kind: Kind, member: &Member, input: &Value) -> laravel::Result<Option<Value>> {
    let text = |key: &str| input[key].as_str().unwrap_or_default().to_owned();
    let items = match kind {
        Kind::Apps => apps(member).await?,
        Kind::Members => member_list(member).await?,
        Kind::Installations => {
            let Some(environment) = environment(member, &text("app"), &text("environment")).await? else {
                return Ok(None);
            };
            installation_list(&environment).await?
        }
        Kind::Environments | Kind::Features | Kind::Reviews | Kind::Activity => {
            let Some(application) = application(member, &text("app")).await? else {
                return Ok(None);
            };
            match kind {
                Kind::Environments => environment_list(&application).await?,
                Kind::Features => feature_list(&application).await?,
                Kind::Reviews => review_list(member, &application).await?,
                _ => activity_list(member, &application).await?,
            }
        }
    };
    Ok(Some(
        json!({ "items": items.into_iter().take(MAX_ITEMS).collect::<Vec<_>>() }),
    ))
}

/// The member's organization's application `slug`, if any.
async fn application(member: &Member, slug: &str) -> laravel::Result<Option<HostApplication>> {
    HostApplication::query()
        .filter(HostApplication::organization_id.eq(member.organization_id) & HostApplication::slug.eq(slug))
        .first()
        .await
}

async fn environment(member: &Member, app: &str, name: &str) -> laravel::Result<Option<Environment>> {
    let Some(application) = application(member, app).await? else {
        return Ok(None);
    };
    Environment::query()
        .filter(Environment::application_id.eq(application.id) & Environment::name.eq(name))
        .first()
        .await
}

/// A JSON string of anything that serializes to one (timestamps, enums), else `null`.
fn words(value: impl Serialize) -> Value {
    match serde_json::to_value(value) {
        Ok(Value::String(text)) => Value::String(text),
        _ => Value::Null,
    }
}

/// A protocol value that is a string, else `null`.
fn string_or_null(value: &Value) -> Value {
    value
        .as_str()
        .map_or(Value::Null, |text| Value::String(text.to_owned()))
}

async fn apps(member: &Member) -> laravel::Result<Vec<Value>> {
    member.authorize(Ability::View)?;
    let applications = environments::applications(member).await?;
    Ok(applications
        .iter()
        .map(|application| json!({ "slug": application.slug, "name": application.name }))
        .collect())
}

async fn member_list(member: &Member) -> laravel::Result<Vec<Value>> {
    member.authorize(Ability::View)?;
    let list = members::list(member).await?;
    Ok(list
        .iter()
        .map(|view| json!({ "name": view.name, "role": words(view.role) }))
        .collect())
}

async fn environment_list(application: &HostApplication) -> laravel::Result<Vec<Value>> {
    let list = environments::list(application).await?;
    Ok(list
        .iter()
        .map(|environment| {
            json!({
                "name": environment.name,
                "isTest": environment.is_test,
                "generation": environment.last_generation.max(0),
            })
        })
        .collect())
}

async fn feature_list(application: &HostApplication) -> laravel::Result<Vec<Value>> {
    let list = drafts::console_features(application).await?;
    Ok(list
        .iter()
        .map(|feature| {
            json!({
                "slug": feature.slug,
                "name": feature.display_name.clone().unwrap_or_else(|| feature.slug.clone()),
                "madeByTenant": feature.owner_tenant_id.is_some(),
            })
        })
        .collect())
}

async fn installation_list(environment: &Environment) -> laravel::Result<Vec<Value>> {
    let tenants = environments::tenants(environment).await?;
    let features = crate::models::Feature::query()
        .filter(crate::models::Feature::application_id.eq(environment.application_id))
        .get()
        .await?;
    let mut items = Vec::new();
    for installation in installations::for_environment(environment)
        .await?
        .into_iter()
        .take(MAX_ITEMS)
    {
        let (Some(tenant), Some(feature)) = (
            tenants.iter().find(|tenant| tenant.id == installation.tenant_id),
            features.iter().find(|feature| feature.id == installation.feature_id),
        ) else {
            continue;
        };
        let version = version_of(installation.artifact_id).await?;
        items.push(json!({
            "tenant": tenant.external_id,
            "tenantName": tenant.name,
            "feature": feature.slug,
            "version": version,
            "state": words(installation.desired_state),
        }));
    }
    Ok(items)
}

async fn version_of(artifact: Uuid) -> laravel::Result<Option<String>> {
    Ok(Artifact::find(artifact).await?.map(|artifact| artifact.version))
}

async fn review_list(member: &Member, application: &HostApplication) -> laravel::Result<Vec<Value>> {
    let inbox = console_reviews::inbox(member, application).await?;
    Ok(inbox
        .waiting
        .iter()
        .chain(&inbox.decided)
        .map(|row| {
            json!({
                "id": row.id.to_string(),
                "environment": row.environment,
                "tenant": row.tenant.name.clone().unwrap_or_else(|| row.tenant.external_id.clone()),
                "feature": string_or_null(&row.feature),
                "version": string_or_null(&row.version),
                "state": words(row.state),
                "requestedAt": words(row.requested_at),
            })
        })
        .collect())
}

async fn activity_list(member: &Member, application: &HostApplication) -> laravel::Result<Vec<Value>> {
    let entries = console_activity::activity(member, application, &Filters::default(), ACTIVITY_ENTRIES).await?;
    Ok(entries
        .iter()
        .map(|entry| {
            json!({
                "kind": entry.kind,
                "environment": entry.environment,
                "tenant": entry.tenant.name.clone().unwrap_or_else(|| entry.tenant.external_id.clone()),
                "feature": entry.feature,
                "version": entry.version,
                "at": words(entry.at),
            })
        })
        .collect())
}
