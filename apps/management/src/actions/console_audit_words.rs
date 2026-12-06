//! The sentences of `console_audit`: one per audit action, in the Console's voice. Names come
//! from the records the event points at; ids, digests and action codes never appear. An action
//! without its own sentence still reads as words ("Installation updated by Ada").

use laravel::str::Uuid;
use serde_json::Value;

use crate::actions::console_audit::{
    AuditLine, AuditLink, Context, FeatureWords, TenantWords, field, humanize, person_reason, request_of,
};
use crate::models::{AuditEvent, CredentialKind};

pub fn line(context: &Context, event: &AuditEvent) -> AuditLine {
    let request = request_of(event).and_then(|id| Some((id, context.requests.get(&id)?)));
    let tenant = request
        .and_then(|(_, request)| request.tenant.clone())
        .or_else(|| context.tenant(event))
        .or_else(|| subject_tenant(context, event))
        .or_else(|| owner(context, event));
    let actor = actor(context, event, tenant.as_ref());
    let (sentence, link) = phrase(context, event, &actor, tenant.as_ref());
    // A request's page explains every step of it, so that is where its events lead.
    let link = request
        .and_then(|(id, _)| {
            context
                .environment_href(event, &format!("/reviews/{id}"))
                .map(|href| AuditLink {
                    href,
                    label: "See the request",
                })
        })
        .or(link);
    AuditLine {
        sentence,
        link,
        actor,
        reason: person_reason(event),
    }
}

/// Who did it, in words.
fn actor(context: &Context, event: &AuditEvent, tenant: Option<&TenantWords>) -> String {
    let user = || {
        event
            .actor_id
            .split(':')
            .next()
            .and_then(|id| id.parse::<i64>().ok())
            .and_then(|id| context.users.get(&id).cloned())
            .unwrap_or_else(|| "someone on your team".to_owned())
    };
    match event.actor_type.as_str() {
        "user" => user(),
        "user_token" => format!("{} with the CLI", user()),
        "operator" => format!("the operator {}", event.actor_id),
        "policy" => "your publish policy".to_owned(),
        "system" => "Eachform".to_owned(),
        "tenant_actor" => tenant.map_or_else(
            || "a tenant’s admin in Studio".to_owned(),
            |tenant| format!("{} in Studio", tenant.name),
        ),
        "credential" => match Uuid::parse_str(&event.actor_id)
            .ok()
            .and_then(|id| context.credentials.get(&id))
        {
            Some(CredentialKind::Runtime) => "your app’s runtime".to_owned(),
            Some(CredentialKind::BuildWorker) => "the build worker".to_owned(),
            Some(CredentialKind::StudioBroker) => "your app".to_owned(),
            Some(CredentialKind::UserToken) => "a CLI token".to_owned(),
            None => "a credential that no longer exists".to_owned(),
        },
        other => humanize(other).to_lowercase(),
    }
}

/// The tenant an event is about, when it is the subject.
fn subject_tenant(context: &Context, event: &AuditEvent) -> Option<TenantWords> {
    if event.subject_type != "external_tenant" {
        return None;
    }
    context.tenants.get(&Uuid::parse_str(&event.subject_id).ok()?).cloned()
}

/// The tenant a Studio feature belongs to, for events about it.
fn owner(context: &Context, event: &AuditEvent) -> Option<TenantWords> {
    let feature = context.feature(event)?;
    context.tenants.get(&feature.owner?).cloned()
}

fn link(href: Option<String>, label: &'static str) -> Option<AuditLink> {
    href.map(|href| AuditLink { href, label })
}

fn possessive(name: &str) -> String {
    format!("{name}’s")
}

fn capitalized(sentence: &str) -> String {
    let mut chars = sentence.chars();
    chars
        .next()
        .map(|first| first.to_uppercase().chain(chars).collect())
        .unwrap_or_default()
}

fn number(event: &AuditEvent, key: &str) -> Option<i64> {
    [&event.current, &event.previous]
        .into_iter()
        .flatten()
        .find_map(|payload| payload.get(key).and_then(Value::as_i64))
}

fn versioned(feature: &str, version: Option<&str>) -> String {
    version.map_or_else(|| feature.to_owned(), |version| format!("{feature} {version}"))
}

/// The sentence and the page it points at (a request's page overrides it).
fn phrase(
    context: &Context,
    event: &AuditEvent,
    actor: &str,
    tenant: Option<&TenantWords>,
) -> (String, Option<AuditLink>) {
    let a = capitalized(actor);
    let tenant_name = tenant.map_or("a tenant", |tenant| tenant.name.as_str());
    let request = request_of(event).and_then(|id| context.requests.get(&id));
    let feature: Option<FeatureWords> = request
        .and_then(|request| request.feature.clone())
        .or_else(|| context.feature(event))
        .or_else(|| {
            let artifact = Uuid::parse_str(&event.subject_id)
                .ok()
                .filter(|_| event.subject_type == "artifact")
                .and_then(|id| context.artifacts.get(&id))?;
            context.features.get(&artifact.0).cloned()
        });
    let feature_name = feature.as_ref().map_or("a feature", |feature| feature.name.as_str());
    let version = request
        .and_then(|request| request.version.as_deref())
        .or_else(|| field(event, "version"));
    let what = versioned(feature_name, version);
    let environment = context.environment_name(event).unwrap_or("an environment");
    let installs = || link(context.environment_href(event, "/installations"), "See installs");
    let feature_page = || {
        feature
            .as_ref()
            .and_then(|feature| context.app_href(event, &format!("/features/{}", feature.slug)))
    };
    let restore = request.is_some_and(|request| request.restore);
    let asked = if restore { "restore" } else { "publish" };

    match event.action.as_str() {
        "publication.requested" => (format!("{tenant_name} asked to {asked} {what}"), None),
        "publication.approved" => (
            format!(
                "{} request to {asked} {what} was approved by {actor}",
                possessive(tenant_name)
            ),
            None,
        ),
        "publication.refused" => (
            format!(
                "{} request to {asked} {what} was refused by {actor}",
                possessive(tenant_name)
            ),
            None,
        ),
        "installation.created" => (format!("{a} installed {what} for {tenant_name}"), installs()),
        "installation.updated" => {
            let previous_version = event
                .previous
                .as_ref()
                .and_then(|previous| previous.get("version"))
                .and_then(Value::as_str);
            let was_off = event
                .previous
                .as_ref()
                .and_then(|previous| previous.get("state"))
                .and_then(Value::as_str)
                == Some("disabled");
            let sentence = if was_off {
                format!("{a} turned {what} back on for {tenant_name}")
            } else if previous_version.is_some() && previous_version == version {
                format!("{a} changed what {feature_name} may use for {tenant_name}")
            } else {
                format!("{a} moved {tenant_name} to {what}")
            };
            (sentence, installs())
        }
        // A tenant's admin turns the organization's own feature off and on in Studio (ADR-0042).
        "installation.disabled" if event.actor_type == "tenant_actor" => (
            format!("{tenant_name} turned off {feature_name} for their team in Studio"),
            installs(),
        ),
        "installation.enabled" if event.actor_type == "tenant_actor" => (
            format!("{tenant_name} turned {feature_name} back on for their team in Studio"),
            installs(),
        ),
        "installation.disabled" => (format!("{a} turned off {feature_name} for {tenant_name}"), installs()),
        "installation.enabled" => (
            format!("{a} turned {feature_name} back on for {tenant_name}"),
            installs(),
        ),
        "installation.rolled_back" => (format!("{a} rolled {tenant_name} back to {what}"), installs()),
        "artifact.approved" => (
            format!("{a} approved {what} for release"),
            link(feature_page(), "See the feature"),
        ),
        "artifact.resigned" => (
            format!("{what} was signed again after a signing key changed"),
            link(feature_page(), "See the feature"),
        ),
        "build.queued" => (
            match number(event, "revision") {
                Some(revision) => format!("{a} started a build of {feature_name}, revision {revision}"),
                None => format!("{a} started a build of {feature_name}"),
            },
            link(
                context.app_href(event, &format!("/builds/{}", event.subject_id)),
                "See the build",
            ),
        ),
        "build.leased" | "build.succeeded" | "build.failed" | "build.expired" | "build.requeued" => {
            let feature_name = Uuid::parse_str(&event.subject_id)
                .ok()
                .and_then(|id| context.builds.get(&id).copied().flatten())
                .and_then(|feature| context.features.get(&feature))
                .map_or("a feature", |feature| feature.name.as_str());
            let sentence = match event.action.as_str() {
                "build.leased" => format!("The build worker started building {feature_name}"),
                "build.succeeded" => format!("A build of {feature_name} finished"),
                "build.failed" => format!("A build of {feature_name} failed"),
                _ => format!("A build of {feature_name} timed out and was queued again"),
            };
            (
                sentence,
                link(
                    context.app_href(event, &format!("/builds/{}", event.subject_id)),
                    "See the build",
                ),
            )
        }
        "draft.pushed" => (
            match number(event, "revision") {
                Some(revision) => format!("{a} pushed revision {revision} of {feature_name}"),
                None => format!("{a} pushed a new revision of {feature_name}"),
            },
            link(feature_page(), "See the feature"),
        ),
        "snapshot.published" => (
            match number(event, "generation") {
                Some(generation) => format!("Generation {generation} was published to {environment}"),
                None => format!("A new generation was published to {environment}"),
            },
            installs(),
        ),
        "runtime.acknowledged" => {
            let generation = number(event, "generation");
            let failed = field(event, "error").is_some();
            let sentence = match (generation, failed) {
                (_, true) => format!("A runtime in {environment} reported a problem"),
                (Some(generation), false) => format!("A runtime in {environment} now runs generation {generation}"),
                (None, false) => format!("A runtime in {environment} checked in"),
            };
            (
                sentence,
                link(context.environment_href(event, ""), "See the environment"),
            )
        }
        "runtime.pruned" => (
            format!("A runtime that stopped checking in was forgotten in {environment}"),
            link(context.environment_href(event, ""), "See the environment"),
        ),
        "contract.registered" => (
            format!("{a} uploaded a contract to {environment}"),
            link(context.environment_href(event, "/contracts"), "See contracts"),
        ),
        "contract.activated" => (
            format!("{a} made a new contract active in {environment}"),
            link(context.environment_href(event, "/contracts"), "See contracts"),
        ),
        "catalog.registered" => (
            format!("{a} registered what features may read and do in {environment}"),
            link(context.environment_href(event, "/contracts"), "See contracts"),
        ),
        "publish_policy.updated" => (
            format!("{a} changed the publish policy for {environment}"),
            link(context.environment_href(event, "/policy"), "See the policy"),
        ),
        "tenant.mapped" => (format!("{a} added {tenant_name} to {environment}"), installs()),
        "tenant.renamed" => (
            match (tenant, field(event, "name")) {
                (Some(tenant), Some(name)) => format!("{a} named {} “{name}”", tenant.external_id),
                _ => format!("{a} renamed a tenant"),
            },
            installs(),
        ),
        "tenant.studio_eligibility_changed" => {
            let enabled = event
                .current
                .as_ref()
                .and_then(|current| current.get("studioEnabled"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            (
                format!(
                    "{a} turned Studio {} for {tenant_name}",
                    if enabled { "on" } else { "off" }
                ),
                link(context.environment_href(event, ""), "See the environment"),
            )
        }
        "studio.offer.created" => (
            format!("{a} offered {what} to tenants in Studio"),
            link(feature_page(), "See the feature"),
        ),
        "studio.draft.created" => (format!("{a} started a draft"), None),
        "studio.candidate.requested" => (format!("{a} asked to try a change to {feature_name}"), None),
        "studio.feature.renamed" => (
            match field(event, "name") {
                Some(name) => format!("{a} renamed their feature “{name}”"),
                None => format!("{a} renamed their feature"),
            },
            None,
        ),
        "guard_suite.pushed" => (
            format!("{a} pushed compliance checks for {feature_name}"),
            link(feature_page(), "See the feature"),
        ),
        "guard_rollout.reported" => {
            let state = match field(event, "state") {
                Some("staging") => "being set up",
                Some("open") => "on",
                Some("blocked") => "blocked",
                Some("suspended") => "suspended",
                _ => "changed",
            };
            (
                format!(
                    "{a} reported that {} compliance checks are {state}",
                    possessive(tenant_name)
                ),
                installs(),
            )
        }
        "credential.issued" | "credential.revoked" => {
            let kind = match field(event, "kind") {
                Some("runtime") => "a runtime credential",
                Some("studio_broker") => "a Studio connection credential",
                Some("build_worker") => "a build worker credential",
                _ => "a CLI token",
            };
            let verb = if event.action == "credential.issued" {
                "issued"
            } else {
                "revoked"
            };
            let href = context
                .environment_href(event, "/credentials")
                .or_else(|| Some(format!("/orgs/{}/tokens", context.org)));
            (format!("{a} {verb} {kind}"), link(href, "See credentials"))
        }
        "membership.created" | "membership.role_changed" | "membership.removed" | "invitation.accepted" => {
            let person = number(event, "userId")
                .and_then(|id| context.users.get(&id).cloned())
                .unwrap_or_else(|| "someone".to_owned());
            let role = field(event, "role").unwrap_or("member");
            let sentence = match event.action.as_str() {
                "membership.role_changed" => format!("{a} made {person} {}", article(role)),
                "membership.removed" => format!("{a} removed {person} from the organization"),
                _ => format!("{person} joined as {}", article(role)),
            };
            (
                sentence,
                link(Some(format!("/orgs/{}/members", context.org)), "See members"),
            )
        }
        "invitation.created" | "invitation.revoked" => {
            let email = field(event, "email").unwrap_or("someone");
            let sentence = if event.action == "invitation.created" {
                format!(
                    "{a} invited {email} as {}",
                    article(field(event, "role").unwrap_or("member"))
                )
            } else {
                format!("{a} withdrew the invitation for {email}")
            };
            (
                sentence,
                link(Some(format!("/orgs/{}/members", context.org)), "See members"),
            )
        }
        "application.created" => (
            format!("{a} added the application {}", field(event, "slug").unwrap_or("")),
            link(context.app_href(event, ""), "See the application"),
        ),
        "environment.created" => (
            format!("{a} created the environment {}", field(event, "name").unwrap_or("")),
            link(context.environment_href(event, ""), "See the environment"),
        ),
        "environment.lease_changed" => (
            format!("{a} changed how long runtimes in {environment} keep running without the Console"),
            link(context.environment_href(event, ""), "See the environment"),
        ),
        other => (format!("{} by {actor}", humanize(other)), None),
    }
}

fn article(role: &str) -> String {
    let role = humanize(role).to_lowercase();
    if role.starts_with(['a', 'e', 'i', 'o', 'u']) {
        format!("an {role}")
    } else {
        format!("a {role}")
    }
}
