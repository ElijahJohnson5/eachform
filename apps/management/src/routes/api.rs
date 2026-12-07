use laravel::http::middleware::LimitBody;
use laravel::prelude::*;
use serde_json::json;

use crate::actions::drafts::MAX_BUNDLE_BODY_BYTES;
use crate::actions::publish_policies::MAX_BODY_BYTES as MAX_POLICY_BYTES;
use crate::actions::studio_candidates::MAX_BODY_BYTES as MAX_CANDIDATE_BYTES;
use crate::actions::studio_conversations as conversations;
use crate::actions::studio_turns as turns;
use crate::actions::{app_directory, installation_checks as checks, tenant_mappings};
use crate::actions::{studio_features, studio_offers, studio_switches};
use crate::http::handlers::api::{
    apps, build_approvals, build_evidence, build_worker, builds, catalogs, contract_activations, contracts, drafts,
    environments, guard_rollouts, guard_suites, installation_checks, installation_disables, installation_enables,
    installation_rollbacks, installations, me, publication_decisions, publication_requests, publish_policies,
    publish_policy_simulations, review_approvals, review_refusals, reviews, runtime, studio, studio_candidates,
    studio_conversations, studio_publishing, studio_turn_cancellations, studio_turns, tenants,
};
use crate::http::handlers::studio_drafts;
use crate::support::blobs::MAX_BLOB_BYTES;

/// A capability catalog's size cap: the protocol document's own limit.
const MAX_CATALOG_BYTES: usize = 1024 * 1024;

pub fn routes(route: &mut Router) {
    route.get("/version", async || Json(json!({ "laravel": laravel::VERSION })));

    route.prefix("/v1").group(|route| {
        route.get("/me", me::show);

        route.prefix("/studio").group(|route| {
            route
                .post("/sessions", studio::store)
                .middleware(LimitBody::bytes(studio::MAX_EXCHANGE_BYTES));
            route.get("/capabilities", studio::show);
            route
                .post("/drafts", studio_drafts::store)
                .middleware(LimitBody::bytes(1024));
            route.get("/drafts/{id}", studio_drafts::show);
            route.get("/features", studio_publishing::index);
            route.get("/offers/{id}/preview", studio_publishing::preview);
            route
                .post("/offers/{id}/publication", studio_publishing::store)
                .middleware(LimitBody::bytes(4096));
            route.get("/publications/{id}", studio_publishing::show);
            route
                .post("/features/{feature}/rollback", studio_publishing::rollback)
                .middleware(LimitBody::bytes(1024));
            route
                .post("/features/{feature}/name", studio_publishing::rename)
                .middleware(LimitBody::bytes(studio_features::MAX_NAME_BYTES));
            route
                .post("/features/{feature}/turn-off", studio_publishing::turn_off)
                .middleware(LimitBody::bytes(studio_switches::MAX_BODY_BYTES));
            route
                .post("/features/{feature}/turn-on", studio_publishing::turn_on)
                .middleware(LimitBody::bytes(studio_switches::MAX_BODY_BYTES));
            route.get("/conversations", studio_conversations::index);
            route
                .post("/conversations", studio_conversations::store)
                .middleware(LimitBody::bytes(conversations::MAX_START_BYTES));
            route.get("/conversations/{id}", studio_conversations::show);
            route
                .post("/conversations/{id}/turns", studio_conversations::update)
                .middleware(LimitBody::bytes(conversations::MAX_TURN_BYTES));
            route.get("/conversations/{id}/turns/{turn}", studio_turns::show);
            route
                .post("/conversations/{id}/turns/{turn}/lease", studio_turns::store)
                .middleware(LimitBody::bytes(turns::MAX_LEASE_BYTES));
            route
                .post(
                    "/conversations/{id}/turns/{turn}/cancellation",
                    studio_turn_cancellations::store,
                )
                .middleware(LimitBody::bytes(64));
            route
                .post("/conversations/{id}/candidates", studio_candidates::store)
                .middleware(LimitBody::bytes(MAX_CANDIDATE_BYTES));
        });

        // Apps, environments, builds and tenant mappings for the CLI (E7-d).
        route.get("/apps", apps::index);
        route
            .post("/apps", apps::store)
            .middleware(LimitBody::bytes(app_directory::MAX_BODY_BYTES));

        route.prefix("/apps/{app}").group(|route| {
            route.get("/", apps::show);
            route
                .post("/environments", environments::store)
                .middleware(LimitBody::bytes(app_directory::MAX_BODY_BYTES));
            route.get("/environments/{environment}/builds", builds::index);
            route.get("/environments/{environment}/tenants", tenants::index);
            route
                .put("/environments/{environment}/tenants/{tenant}", tenants::update)
                .middleware(LimitBody::bytes(tenant_mappings::MAX_BODY_BYTES));
            route.get("/environments/{environment}/installations", installations::index);
            route
                .post(
                    "/environments/{environment}/installation-checks",
                    installation_checks::store,
                )
                .middleware(LimitBody::bytes(checks::MAX_BODY_BYTES));
            route.post("/environments/{environment}/contracts", contracts::store);
            route.post(
                "/environments/{environment}/contracts/{digest}/activate",
                contract_activations::store,
            );
            route
                .post("/environments/{environment}/catalogs", catalogs::store)
                .middleware(LimitBody::bytes(MAX_CATALOG_BYTES));
            route.get("/environments/{environment}/publish-policy", publish_policies::show);
            route
                .put("/environments/{environment}/publish-policy", publish_policies::update)
                .middleware(LimitBody::bytes(MAX_POLICY_BYTES));
            route.get(
                "/environments/{environment}/publish-policy/revisions",
                publish_policies::revisions,
            );
            route.get(
                "/environments/{environment}/publish-policy/presets",
                publish_policies::presets,
            );
            route
                .post(
                    "/environments/{environment}/publish-policy/simulate",
                    publish_policy_simulations::store,
                )
                .middleware(LimitBody::bytes(MAX_POLICY_BYTES));
            route.get(
                "/environments/{environment}/publication-decisions",
                publication_decisions::index,
            );
            route.get(
                "/environments/{environment}/publication-decisions/{id}",
                publication_decisions::show,
            );
            route.get("/environments/{environment}/reviews", reviews::index);
            route.get("/environments/{environment}/reviews/{id}", reviews::show);
            route
                .post(
                    "/environments/{environment}/reviews/{id}/approve",
                    review_approvals::store,
                )
                .middleware(LimitBody::bytes(4096));
            route
                .post(
                    "/environments/{environment}/reviews/{id}/refuse",
                    review_refusals::store,
                )
                .middleware(LimitBody::bytes(4096));
            route
                .post("/features/{feature}/drafts", drafts::store)
                .middleware(LimitBody::bytes(MAX_BUNDLE_BODY_BYTES));
            route.post("/features/{feature}/drafts/{revision}/builds", builds::store);
            route
                .post("/features/{feature}/suites", guard_suites::store)
                .middleware(LimitBody::bytes(crate::actions::guard_suites::MAX_BODY_BYTES));
            route.get("/features/{feature}/suites", guard_suites::index);
            route
                .post("/environments/{environment}/guard-rollouts", guard_rollouts::store)
                .middleware(LimitBody::bytes(crate::actions::guard_rollouts::MAX_BODY_BYTES));
            route.put(
                "/environments/{environment}/installations/{tenant}/{feature}",
                installations::update,
            );
            route.post(
                "/environments/{environment}/installations/{tenant}/{feature}/disable",
                installation_disables::store,
            );
            route.post(
                "/environments/{environment}/installations/{tenant}/{feature}/enable",
                installation_enables::store,
            );
            route.post(
                "/environments/{environment}/installations/{tenant}/{feature}/rollback",
                installation_rollbacks::store,
            );
            route
                .post("/environments/{environment}/studio-offers", publication_requests::offer)
                .middleware(LimitBody::bytes(studio_offers::MAX_BODY_BYTES));
            route.get(
                "/environments/{environment}/publication-requests",
                publication_requests::index,
            );
            route.post(
                "/environments/{environment}/publication-requests/{id}/approve",
                publication_requests::approve,
            );
            route.post(
                "/environments/{environment}/publication-requests/{id}/refuse",
                publication_requests::refuse,
            );
        });

        route.get("/builds/{id}", builds::show);
        route.post("/builds/{id}/approve", build_approvals::store);
        route.get("/builds/{id}/evidence", build_evidence::show);

        route.prefix("/build-worker").group(|route| {
            route.post("/lease", build_worker::lease);
            route.post("/builds/{id}/heartbeat", build_worker::heartbeat);
            route
                .put("/builds/{id}/blobs/{digest}", build_worker::upload)
                .middleware(LimitBody::bytes(MAX_BLOB_BYTES));
            route.post("/builds/{id}/complete", build_worker::complete);
        });

        route.prefix("/runtime").group(|route| {
            route.get("/snapshots/latest", runtime::latest);
            route.get("/artifacts/{digest}", runtime::artifact);
            route.get("/blobs/{digest}", runtime::blob);
            route.post("/ack", runtime::ack);
        });
    });
}
