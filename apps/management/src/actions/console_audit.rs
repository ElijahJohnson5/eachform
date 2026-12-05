//! Audit events as sentences a provider reads: who did what to which tenant's feature, with a
//! link to the page that explains it, instead of action codes, actor kinds and generated
//! reasons ("Studio publication request <id> (publish policy)"). Read-only: it only looks up the
//! records the events name, within the member's organization. The words are in
//! `console_audit_words`; the raw event stays in the audit log's technical details.

use std::collections::{BTreeMap, BTreeSet};

use laravel::str::Uuid;
use serde::Serialize;
use serde_json::Value;

use crate::actions::console_audit_words;
use crate::models::{
    Artifact, AuditEvent, BuildRun, Credential, CredentialKind, Environment, ExternalTenant, Feature, HostApplication,
    PublicationKind, PublicationRequest, User,
};

/// One audit event, phrased.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuditLine {
    /// A whole sentence, without a final full stop.
    pub sentence: String,
    /// The page that explains it, when there is one.
    pub link: Option<AuditLink>,
    /// Who did it, in words.
    pub actor: String,
    /// The reason a person gave; generated reasons are left out (the sentence says it).
    pub reason: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct AuditLink {
    pub href: String,
    pub label: &'static str,
}

/// A tenant as the Console names it.
#[derive(Debug, Clone)]
pub struct TenantWords {
    pub external_id: String,
    pub name: String,
}

#[derive(Debug, Clone)]
pub struct FeatureWords {
    pub slug: String,
    pub name: String,
    pub owner: Option<Uuid>,
}

#[derive(Debug)]
pub struct RequestWords {
    pub tenant: Option<TenantWords>,
    pub feature: Option<FeatureWords>,
    pub version: Option<String>,
    pub restore: bool,
}

/// Everything the events of one page name, looked up once.
#[derive(Debug, Default)]
pub struct Context {
    pub org: String,
    pub apps: BTreeMap<Uuid, String>,
    pub environments: BTreeMap<Uuid, String>,
    /// Each environment's application (credential events name only the environment).
    pub environment_apps: BTreeMap<Uuid, Uuid>,
    pub users: BTreeMap<i64, String>,
    pub credentials: BTreeMap<Uuid, CredentialKind>,
    pub tenants: BTreeMap<Uuid, TenantWords>,
    /// By environment and the host's id.
    pub tenant_keys: BTreeMap<(Uuid, String), TenantWords>,
    pub features: BTreeMap<Uuid, FeatureWords>,
    /// By application and slug.
    pub feature_keys: BTreeMap<(Uuid, String), FeatureWords>,
    pub requests: BTreeMap<Uuid, RequestWords>,
    /// Artifacts and builds: their feature and version or revision.
    pub artifacts: BTreeMap<Uuid, (Uuid, String)>,
    pub builds: BTreeMap<Uuid, Option<Uuid>>,
}

/// `events` (all of one organization, `org` its slug) as lines, in the same order.
pub async fn lines(org: &str, organization_id: Uuid, events: &[AuditEvent]) -> laravel::Result<Vec<AuditLine>> {
    let context = Context::load(org, organization_id, events).await?;
    Ok(events
        .iter()
        .map(|event| console_audit_words::line(&context, event))
        .collect())
}

/// A string member of the event's `current` (else `previous`) payload.
pub fn field<'a>(event: &'a AuditEvent, key: &str) -> Option<&'a str> {
    [&event.current, &event.previous]
        .into_iter()
        .flatten()
        .find_map(|payload| payload.get(key).and_then(Value::as_str))
}

/// The publication request an event concerns: its subject, a `publicationRequest` member, or
/// the id in a generated reason.
pub fn request_of(event: &AuditEvent) -> Option<Uuid> {
    if event.subject_type == "publication_request" {
        return Uuid::parse_str(&event.subject_id).ok();
    }
    field(event, "publicationRequest")
        .and_then(|id| Uuid::parse_str(id).ok())
        .or_else(|| {
            event
                .reason
                .as_deref()?
                .strip_prefix("Studio publication request ")?
                .split_whitespace()
                .next()
                .and_then(|id| Uuid::parse_str(id).ok())
        })
}

/// Words a person wrote, as opposed to reasons the control plane generates.
pub fn person_reason(event: &AuditEvent) -> Option<String> {
    let reason = event.reason.as_deref()?.trim();
    let generated = !matches!(event.actor_type.as_str(), "user" | "user_token" | "operator")
        || reason.starts_with("Studio publication request ")
        || reason == "Studio rollback";
    (!generated && !reason.is_empty()).then(|| reason.to_owned())
}

/// `equipment-management` → `Equipment management`; a name its owner gave wins.
pub fn feature_words(feature: &Feature) -> FeatureWords {
    let name = feature.display_name.clone().unwrap_or_else(|| {
        if feature.owner_tenant_id.is_some() {
            "a tenant’s own feature".to_owned()
        } else {
            humanize(&feature.slug)
        }
    });
    FeatureWords {
        slug: feature.slug.clone(),
        name,
        owner: feature.owner_tenant_id,
    }
}

pub fn humanize(identifier: &str) -> String {
    let sentence = identifier
        .split(['-', '_', '.', ' '])
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = sentence.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

fn tenant_words(tenant: &ExternalTenant) -> TenantWords {
    TenantWords {
        external_id: tenant.external_id.clone(),
        name: tenant.name.clone().unwrap_or_else(|| tenant.external_id.clone()),
    }
}

fn user_ids(event: &AuditEvent) -> Vec<i64> {
    let mut ids = Vec::new();
    if matches!(event.actor_type.as_str(), "user" | "user_token")
        && let Some(id) = event.actor_id.split(':').next().and_then(|id| id.parse().ok())
    {
        ids.push(id);
    }
    for payload in [&event.current, &event.previous].into_iter().flatten() {
        if let Some(id) = payload.get("userId").and_then(Value::as_i64) {
            ids.push(id);
        }
    }
    ids
}

impl Context {
    async fn load(org: &str, organization_id: Uuid, events: &[AuditEvent]) -> laravel::Result<Self> {
        let mut context = Self {
            org: org.to_owned(),
            ..Self::default()
        };
        let applications = HostApplication::query()
            .filter(HostApplication::organization_id.eq(organization_id))
            .get()
            .await?;
        let application_ids: Vec<Uuid> = applications.iter().map(|application| application.id).collect();
        context.apps = applications
            .into_iter()
            .map(|application| (application.id, application.slug))
            .collect();
        if !application_ids.is_empty() {
            for environment in Environment::query()
                .filter(Environment::application_id.is_in(application_ids.clone()))
                .get()
                .await?
            {
                context
                    .environment_apps
                    .insert(environment.id, environment.application_id);
                context.environments.insert(environment.id, environment.name);
            }
        }

        let users: BTreeSet<i64> = events.iter().flat_map(user_ids).collect();
        if !users.is_empty() {
            context.users = User::query()
                .filter(User::id.is_in(users.into_iter().collect::<Vec<_>>()))
                .get()
                .await?
                .into_iter()
                .map(|user| (user.id, user.name))
                .collect();
        }
        let credentials: Vec<Uuid> = events
            .iter()
            .filter(|event| event.actor_type == "credential")
            .filter_map(|event| Uuid::parse_str(&event.actor_id).ok())
            .collect();
        if !credentials.is_empty() {
            context.credentials = Credential::query()
                .filter(Credential::id.is_in(credentials))
                .get()
                .await?
                .into_iter()
                .map(|credential| (credential.id, credential.kind))
                .collect();
        }

        let subjects = |kind: &str| -> Vec<Uuid> {
            events
                .iter()
                .filter(|event| event.subject_type == kind)
                .filter_map(|event| Uuid::parse_str(&event.subject_id).ok())
                .collect()
        };
        let request_ids: BTreeSet<Uuid> = events.iter().filter_map(request_of).collect();
        let requests = if request_ids.is_empty() {
            Vec::new()
        } else {
            PublicationRequest::query()
                .filter(PublicationRequest::id.is_in(request_ids.into_iter().collect::<Vec<_>>()))
                .filter(
                    PublicationRequest::environment_id.is_in(context.environments.keys().copied().collect::<Vec<_>>()),
                )
                .get()
                .await?
        };
        let mut artifact_ids = subjects("artifact");
        artifact_ids.extend(requests.iter().map(|request| request.artifact_id));
        if !artifact_ids.is_empty() && !application_ids.is_empty() {
            context.artifacts = Artifact::query()
                .filter(Artifact::id.is_in(artifact_ids) & Artifact::application_id.is_in(application_ids.clone()))
                .get()
                .await?
                .into_iter()
                .map(|artifact| (artifact.id, (artifact.feature_id, artifact.version)))
                .collect();
        }
        let build_ids = subjects("build_run");
        if !build_ids.is_empty() && !application_ids.is_empty() {
            context.builds = BuildRun::query()
                .filter(BuildRun::id.is_in(build_ids) & BuildRun::application_id.is_in(application_ids.clone()))
                .get()
                .await?
                .into_iter()
                .map(|run| (run.id, run.feature_id))
                .collect();
        }

        context.load_features(events, &requests, &application_ids).await?;
        context.load_tenants(events, &requests).await?;
        context.requests = requests
            .into_iter()
            .map(|request| {
                let words = RequestWords {
                    tenant: context.tenants.get(&request.tenant_id).cloned(),
                    feature: context.features.get(&request.feature_id).cloned(),
                    version: context
                        .artifacts
                        .get(&request.artifact_id)
                        .map(|(_, version)| version.clone()),
                    restore: request.kind == PublicationKind::Rollback,
                };
                (request.id, words)
            })
            .collect();
        Ok(context)
    }

    async fn load_features(
        &mut self,
        events: &[AuditEvent],
        requests: &[PublicationRequest],
        application_ids: &[Uuid],
    ) -> laravel::Result<()> {
        if application_ids.is_empty() {
            return Ok(());
        }
        let mut ids: BTreeSet<Uuid> = requests.iter().map(|request| request.feature_id).collect();
        ids.extend(self.artifacts.values().map(|(feature, _)| *feature));
        ids.extend(self.builds.values().flatten());
        let slugs: BTreeSet<String> = events
            .iter()
            .filter_map(|event| field(event, "feature"))
            .map(str::to_owned)
            .collect();
        let mut features = Vec::new();
        if !ids.is_empty() {
            features.extend(
                Feature::query()
                    .filter(
                        Feature::id.is_in(ids.into_iter().collect::<Vec<_>>())
                            & Feature::application_id.is_in(application_ids.to_vec()),
                    )
                    .get()
                    .await?,
            );
        }
        if !slugs.is_empty() {
            features.extend(
                Feature::query()
                    .filter(
                        Feature::slug.is_in(slugs.into_iter().collect::<Vec<_>>())
                            & Feature::application_id.is_in(application_ids.to_vec()),
                    )
                    .get()
                    .await?,
            );
        }
        for feature in features {
            let words = feature_words(&feature);
            self.feature_keys
                .insert((feature.application_id, feature.slug.clone()), words.clone());
            self.features.insert(feature.id, words);
        }
        Ok(())
    }

    async fn load_tenants(&mut self, events: &[AuditEvent], requests: &[PublicationRequest]) -> laravel::Result<()> {
        let environments: Vec<Uuid> = self.environments.keys().copied().collect();
        if environments.is_empty() {
            return Ok(());
        }
        let mut ids: BTreeSet<Uuid> = requests.iter().map(|request| request.tenant_id).collect();
        ids.extend(self.features.values().filter_map(|feature| feature.owner));
        ids.extend(
            events
                .iter()
                .filter(|event| event.subject_type == "external_tenant")
                .filter_map(|event| Uuid::parse_str(&event.subject_id).ok()),
        );
        let external: BTreeSet<String> = events
            .iter()
            .filter_map(|event| field(event, "tenant").or_else(|| field(event, "externalId")))
            .map(str::to_owned)
            .collect();
        let mut tenants = Vec::new();
        if !ids.is_empty() {
            tenants.extend(
                ExternalTenant::query()
                    .filter(
                        ExternalTenant::id.is_in(ids.into_iter().collect::<Vec<_>>())
                            & ExternalTenant::environment_id.is_in(environments.clone()),
                    )
                    .get()
                    .await?,
            );
        }
        if !external.is_empty() {
            tenants.extend(
                ExternalTenant::query()
                    .filter(
                        ExternalTenant::external_id.is_in(external.into_iter().collect::<Vec<_>>())
                            & ExternalTenant::environment_id.is_in(environments),
                    )
                    .get()
                    .await?,
            );
        }
        for tenant in tenants {
            let words = tenant_words(&tenant);
            self.tenant_keys
                .insert((tenant.environment_id, tenant.external_id.clone()), words.clone());
            self.tenants.insert(tenant.id, words);
        }
        Ok(())
    }

    /// The tenant an event names by the host's id, in the event's environment.
    pub fn tenant(&self, event: &AuditEvent) -> Option<TenantWords> {
        let external = field(event, "tenant").or_else(|| field(event, "externalId"))?;
        Some(
            event
                .environment_id
                .and_then(|environment| self.tenant_keys.get(&(environment, external.to_owned())))
                .cloned()
                .unwrap_or_else(|| TenantWords {
                    external_id: external.to_owned(),
                    name: external.to_owned(),
                }),
        )
    }

    /// The feature an event names by slug, in the event's application.
    pub fn feature(&self, event: &AuditEvent) -> Option<FeatureWords> {
        let slug = field(event, "feature")?;
        Some(
            event
                .application_id
                .and_then(|application| self.feature_keys.get(&(application, slug.to_owned())))
                .cloned()
                .unwrap_or_else(|| FeatureWords {
                    slug: slug.to_owned(),
                    name: humanize(slug),
                    owner: None,
                }),
        )
    }

    /// `/orgs/{org}/apps/{app}{rest}` for the event's application.
    pub fn app_href(&self, event: &AuditEvent, rest: &str) -> Option<String> {
        let application = event
            .application_id
            .or_else(|| self.environment_apps.get(&event.environment_id?).copied())?;
        let app = self.apps.get(&application)?;
        Some(format!("/orgs/{}/apps/{app}{rest}", self.org))
    }

    /// `/orgs/{org}/apps/{app}/environments/{environment}{rest}` for the event's environment.
    pub fn environment_href(&self, event: &AuditEvent, rest: &str) -> Option<String> {
        let environment = self.environments.get(&event.environment_id?)?;
        self.app_href(event, &format!("/environments/{environment}{rest}"))
    }

    pub fn environment_name(&self, event: &AuditEvent) -> Option<&str> {
        self.environments.get(&event.environment_id?).map(String::as_str)
    }
}
