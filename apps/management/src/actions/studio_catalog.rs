//! What a Studio tenant admin sees (ADR-0020): the trusted revisions offered in the tenant's
//! environment, the tenant's own installation, requests and revision history per feature, and an
//! offered revision's preview package. Every lookup is scoped to the principal's environment and
//! tenant first; another tenant's ids are not found.

use std::collections::BTreeMap;

use laravel::str::Uuid;
use serde_json::{Value, json};

use crate::actions::publication_binding::{self, Subject};
use crate::actions::publication_requests;
use crate::actions::publication_status;
use crate::actions::revision_contents;
use crate::actions::studio::Principal;
use crate::actions::studio_review;
use crate::actions::{change_facts, contracts, installation_history, policy_decisions};
use crate::actions::{studio_base, studio_features, studio_installed};
use crate::models::{
    Artifact, Environment, ExternalTenant, Feature, Installation, PublicationKind, PublicationRequest, StudioCandidate,
    StudioOffer,
};
use crate::support::blobs;
use crate::support::errors::{OrNotFound, Refusal};

const RECENT_REQUESTS: u64 = 10;

async fn scope(principal: &Principal) -> laravel::Result<(Environment, ExternalTenant)> {
    let environment = Environment::find(principal.environment_id).await?.or_not_found()?;
    let tenant = ExternalTenant::query()
        .filter(ExternalTenant::id.eq(principal.tenant_id) & ExternalTenant::environment_id.eq(environment.id))
        .first()
        .await?
        .or_not_found()?;
    Ok((environment, tenant))
}

/// Features with revisions offered in the environment and the tenant's own features (ADR-0033),
/// each with this tenant's state.
pub async fn features(principal: &Principal) -> laravel::Result<Value> {
    let (environment, tenant) = scope(principal).await?;
    let offers = StudioOffer::query()
        .filter(
            StudioOffer::environment_id.eq(environment.id)
                & StudioOffer::superseded_at.is_null()
                & (StudioOffer::tenant_id.is_null() | StudioOffer::tenant_id.eq(tenant.id)),
        )
        .order_by(StudioOffer::created_at.asc())
        .get()
        .await?;
    let mut by_feature: BTreeMap<Uuid, Vec<StudioOffer>> = BTreeMap::new();
    for offer in offers {
        by_feature.entry(offer.feature_id).or_default().push(offer);
    }
    for own in Feature::query()
        .filter(studio_features::tenant_made(principal))
        .select_column(Feature::id)
        .get()
        .await?
    {
        by_feature.entry(own).or_default();
    }
    let installed =
        studio_installed::Context::of(&environment, publication_requests::tenant_actor(principal).id).await?;
    let mut features = Vec::new();
    for (feature_id, offers) in by_feature {
        let feature = Feature::find(feature_id).await?.or_not_found()?;
        features.push(feature_view(&environment, &tenant, &feature, &offers, &installed).await?);
    }
    Ok(json!({ "features": features }))
}

async fn feature_view(
    environment: &Environment,
    tenant: &ExternalTenant,
    feature: &Feature,
    offers: &[StudioOffer],
    installed: &studio_installed::Context,
) -> laravel::Result<Value> {
    let installation = Installation::query()
        .filter(
            Installation::environment_id.eq(environment.id)
                & Installation::tenant_id.eq(tenant.id)
                & Installation::feature_id.eq(feature.id),
        )
        .first()
        .await?;
    let mut offered = Vec::new();
    let newest_provider = offers
        .iter()
        .rfind(|offer| offer.tenant_id.is_none())
        .map(|offer| offer.id);
    for offer in offers {
        let artifact = Artifact::find(offer.artifact_id).await?.or_not_found()?;
        let mut view = json!({
            "id": offer.id,
            "version": offer.version,
            "artifactDigest": artifact.digest,
            "offeredAt": offer.created_at,
            "origin": origin_view(offer).await?,
        });
        // A template the tenant doesn't use yet says what it is and what it adds.
        if installation.is_none() && Some(offer.id) == newest_provider {
            view["template"] = template_view(&artifact).await?;
        }
        offered.push(view);
    }
    let requests = PublicationRequest::query()
        .filter(
            PublicationRequest::environment_id.eq(environment.id)
                & PublicationRequest::tenant_id.eq(tenant.id)
                & PublicationRequest::feature_id.eq(feature.id),
        )
        .order_by(PublicationRequest::created_at.desc())
        .limit(RECENT_REQUESTS)
        .get()
        .await?;
    let mut request_views = Vec::new();
    for request in &requests {
        request_views.push(json!(publication_status::view(request).await?));
    }

    let first_request = match &installation {
        Some(installation) => installation_history::revisions(installation.id)
            .await?
            .first()
            .and_then(|revision| revision.publication_request_id),
        None => None,
    };
    let (active, history, switches) = match &installation {
        Some(installation) => {
            let artifact = Artifact::find(installation.artifact_id).await?.or_not_found()?;
            let candidate = studio_base::candidate_of(&artifact, tenant.id).await?;
            let mut active = json!({
                "version": artifact.version,
                "artifactDigest": artifact.digest,
                "origin": candidate.map(|candidate| json!({ "kind": "studio_draft", "draftVersion": candidate.draft_version })),
                "state": installation.desired_state,
                "observedGeneration": installation.observed_generation,
                "observedArtifactDigest": installation.observed_artifact_digest,
                "observedAt": installation.observed_at,
                // Where the running revision shows in the host app, so Studio opened on a page
                // can say what is already there (names only, never trees or data).
                "slots": installed_slots(&artifact),
            });
            // Who turned it off, whether the app runs its state yet, and where it shows (ADR-0042).
            if let (Some(active), Value::Object(extras)) =
                (active.as_object_mut(), installed.extras(installation, &artifact))
            {
                active.extend(extras);
            }
            (
                active,
                history_view(installation).await?,
                studio_installed::switches(installation).await?,
            )
        }
        None => (Value::Null, Vec::new(), Vec::new()),
    };
    Ok(json!({
        "feature": feature.slug,
        "name": feature.display_name,
        "owner": if feature.owner_tenant_id.is_some() { "tenant" } else { "provider" },
        "origin": studio_features::origin(feature, installation.as_ref(), first_request),
        "active": active,
        "offers": offered,
        "requests": request_views,
        "history": history,
        "switches": switches,
    }))
}

/// The host slots a revision puts panels in (its manifest's `ui` keys), in name order.
fn installed_slots(artifact: &Artifact) -> Vec<String> {
    artifact.manifest["ui"]
        .as_object()
        .map(|ui| ui.keys().cloned().collect())
        .unwrap_or_default()
}

/// What a template is and adds: the revision's description and its pages and collections.
async fn template_view(artifact: &Artifact) -> laravel::Result<Value> {
    let contents = revision_contents::load(artifact).await?;
    let description = artifact.manifest["description"]
        .as_str()
        .map(|text| text.trim().to_owned());
    Ok(json!({
        "description": description,
        "pages": contents.pages.iter().map(|page| page.page.title.clone()).collect::<Vec<_>>(),
        "slots": artifact.manifest["ui"].as_object().map(|_| installed_slots(artifact)),
        "collections": contents.collections(),
    }))
}

/// `null` for a provider offer; the conversation and draft of a Studio draft build.
async fn origin_view(offer: &StudioOffer) -> laravel::Result<Value> {
    let Some(id) = offer.candidate_id else {
        return Ok(Value::Null);
    };
    let candidate = StudioCandidate::find(id).await?.or_not_found()?;
    Ok(json!({
        "kind": "studio_draft",
        "conversation": candidate.conversation_id,
        "draftVersion": candidate.draft_version,
        "planDigest": candidate.plan_digest,
    }))
}

/// The distinct revisions the installation had, newest first, with whether each is current and,
/// for one published from Studio, its draft (ADR-0025).
async fn history_view(installation: &Installation) -> laravel::Result<Vec<Value>> {
    let revisions = installation_history::revisions(installation.id).await?;
    let mut seen = Vec::new();
    let mut out = Vec::new();
    for revision in revisions.iter().rev() {
        if seen.contains(&revision.artifact_id) {
            continue;
        }
        seen.push(revision.artifact_id);
        let artifact = Artifact::find(revision.artifact_id).await?.or_not_found()?;
        let candidate = studio_base::candidate_of(&artifact, installation.tenant_id).await?;
        out.push(json!({
            "version": artifact.version,
            "artifactDigest": artifact.digest,
            "since": revision.created_at,
            "current": revision.artifact_id == installation.artifact_id,
            "origin": candidate.map(|candidate| json!({ "kind": "studio_draft", "draftVersion": candidate.draft_version })),
        }));
    }
    Ok(out)
}

/// An offered revision's preview package: its pages and storage, the pinned fixtures, what it
/// proposes and changes, and the binding a request for it would carry (or why none can be made).
pub async fn preview(principal: &Principal, offer_id: Uuid) -> laravel::Result<Value> {
    let (environment, tenant) = scope(principal).await?;
    let offer = publication_requests::offer_in_scope(principal, offer_id).await?;
    let fixtures = blobs::get_json(&offer.fixtures_digest).await?;
    let subject = publication_binding::subject(&environment, &tenant, offer).await?;
    let derived = match publication_binding::derive(&subject).await {
        Ok(derived) => publication_binding::blockers(&subject).await.map(|()| derived),
        Err(error) => Err(error),
    };
    let (binding, problem) = match derived {
        Ok((binding, digest)) => (json!({ "document": binding, "digest": digest }), Value::Null),
        Err(error) => match error.downcast_ref::<Refusal>() {
            Some(refusal) => (
                Value::Null,
                json!({ "code": refusal.code, "message": refusal.message, "details": refusal.details }),
            ),
            None => return Err(error),
        },
    };
    let contract = contracts::active(&environment).await?.map(|contract| contract.bundle);
    let operations = publication_binding::proposed_operations(&subject)?;
    let review = studio_review::review(&subject.contents, &operations, contract.as_ref());
    let active_review = active_review(&subject, contract.as_ref()).await?;
    let mut changes = studio_review::changes(active_review.as_ref().map(|(_, review)| review), &review);
    let (decision, layouts) = predicted_decision(&subject).await?;
    // A page's layout (ADR-0031) is in no page, record or permission: said from its own fact, as
    // the draft's changes say it, so the list never claims that nothing people see changes.
    changes.extend(layouts);
    let pages: Vec<Value> = subject
        .contents
        .pages
        .iter()
        .map(|page| {
            json!({
                "id": page.id,
                "slug": page.page.slug,
                "title": page.page.title,
                "navigation": page.page.navigation.as_ref().map(|entry| &entry.label),
                "audience": page.page.audience.as_ref().map(|audience| &audience.roles),
                "parent": page.page.parent,
                "tree": page.tree,
            })
        })
        .collect();
    Ok(json!({
        "offer": {
            "id": subject.offer.id,
            "feature": subject.feature.slug,
            "version": subject.artifact.version,
            "artifactDigest": subject.artifact.digest,
            "manifestDigest": subject.artifact.descriptor["manifest"]["digest"],
            "reportDigest": subject.run.report_digest,
            "buildId": subject.run.id,
            "contractDigest": subject.artifact.contract_digest,
            "catalogDigest": subject.offer.catalog_digest,
            "fixturesDigest": subject.offer.fixtures_digest,
            "origin": origin_view(&subject.offer).await?,
        },
        "kind": "tested_artifact",
        "tenant": tenant.external_id,
        "pages": pages,
        "storage": subject.contents.storage_document,
        "fixtures": fixtures,
        "review": review,
        "active": active_review.map(|(artifact, _)| json!({ "version": artifact.version, "artifactDigest": artifact.digest })),
        "changes": changes,
        "binding": binding,
        "problem": problem,
        "decision": decision,
    }))
}

/// What the current publish policy would decide if the tenant published now (ADR-0027): the
/// outcome, plain-language reasons and alternatives. A prediction only: publishing decides again
/// under the environment lock. A predicted denial is recorded (once per revision, policy and
/// facts): Studio shows no Publish button for it, so this is the tenant's only attempt.
/// Also the layouts the revision changes (`region_layout`, from its `region.replace` facts) and
/// the menus it arranges (`menu_arrangement`, from its `navigation.*` facts, ADR-0041).
async fn predicted_decision(subject: &Subject) -> laravel::Result<(Value, Vec<studio_review::Change>)> {
    let facts = policy_decisions::facts_or_unavailable(change_facts::for_subject(subject).await)?;
    let evaluation = policy_decisions::evaluate(
        &subject.environment,
        &subject.tenant,
        subject.feature.id,
        &subject.artifact,
        facts,
    )
    .await?;
    if evaluation.outcome() == eachform_protocol::Outcome::Deny {
        let decided = policy_decisions::Subject {
            environment: &subject.environment,
            tenant: &subject.tenant,
            feature_id: subject.feature.id,
            artifact_id: subject.artifact.id,
            kind: PublicationKind::Publish,
            request_id: None,
            binding_digest: None,
        };
        policy_decisions::record_denial(&decided, &evaluation).await?;
    }
    let layouts = evaluation
        .decision
        .facts
        .iter()
        .filter_map(|fact| match fact.fact.as_str() {
            "region.replace" => Some(("region_layout", fact)),
            "navigation.arrange" | "navigation.hide" => Some(("menu_arrangement", fact)),
            _ => None,
        })
        .map(|(kind, fact)| studio_review::Change {
            kind,
            subject: fact.subject.clone(),
            before: Value::Null,
            after: json!(capitalized(&fact.summary)),
        })
        .collect();
    Ok((
        json!({
            "outcome": evaluation.outcome().as_str(),
            "reasons": evaluation.decision.reasons,
            "alternatives": evaluation.alternatives(),
            "rules": evaluation.decision.rules,
            "policy": evaluation.policy.digest,
        }),
        layouts,
    ))
}

/// `text` with its first letter in upper case.
fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    chars
        .next()
        .map_or_else(String::new, |first| first.to_uppercase().chain(chars).collect())
}

async fn active_review(
    subject: &Subject,
    contract: Option<&Value>,
) -> laravel::Result<Option<(Artifact, studio_review::Review)>> {
    let Some(installation) = &subject.installation else {
        return Ok(None);
    };
    let artifact = Artifact::find(installation.artifact_id).await?.or_not_found()?;
    let contents = revision_contents::load(&artifact).await?;
    let operations = installation.collection_operations.clone();
    let review = studio_review::review(&contents, &operations, contract);
    Ok(Some((artifact, review)))
}

/// One of the principal's own requests (another tenant's id is not found).
pub async fn request(principal: &Principal, id: Uuid) -> laravel::Result<Value> {
    let request = PublicationRequest::query()
        .filter(
            PublicationRequest::id.eq(id)
                & PublicationRequest::environment_id.eq(principal.environment_id)
                & PublicationRequest::tenant_id.eq(principal.tenant_id),
        )
        .first()
        .await?
        .or_not_found()?;
    Ok(json!(publication_status::view(&request).await?))
}
