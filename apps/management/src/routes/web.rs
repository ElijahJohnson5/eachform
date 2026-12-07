use laravel::auth::{Authenticate, RedirectIfAuthenticated};
use laravel::http::middleware::{LimitBody, PreventRequestForgery};
use laravel::prelude::*;

use crate::actions::drafts::MAX_BUNDLE_BODY_BYTES;
use crate::http::handlers::{
    activity, applications, artifact_previews, audit_events, build_approvals, builds, contract_activations, contracts,
    credentials, custom_pages, customizations, dashboard, decisions, draft_diffs, draft_previews, drafts,
    eachform_host, environment_leases, environments, features, fixture_checks, installation_disables,
    installation_enables, installation_rollbacks, installations, integration_guides, invitation_acceptances,
    invitation_sign_ins, invitations, member_invitations, members, organizations, policies, policy_simulations,
    review_approvals, review_refusals, reviews, runtime_credentials, sessions, studio_eligibility, tenant_names,
    tenants, tokens, welcome,
};

pub fn routes(route: &mut Router) {
    route.get("/", welcome::show);

    route.middleware(RedirectIfAuthenticated).group(|route| {
        route.get("/login", sessions::create);
        route.post("/login", sessions::store);
        route.post("/invitations/{token}/account", invitation_acceptances::create);
    });

    // An invitation's link works signed in or not (security review P3X-1).
    route.get("/invitations/{token}", invitations::show);

    // The Console as an Eachform host (DF-7, off unless EACHFORM_CONSOLE_FEATURES is on): one
    // catch-all for the SDK's browser routes, `/api/eachform/orgs/{org}/slots` and the rest. The
    // SDK checks CSRF and identity itself, in its own order (handlers/eachform_host.rs), so a
    // guest gets a JSON 401, not a redirect, and `GET /api/eachform/slots` answers 405.
    route
        .any("/api/eachform/{*rest}", eachform_host::handle)
        .middleware(LimitBody::bytes(eachform_host::MAX_BODY_BYTES))
        .without_middleware::<PreventRequestForgery>();
    // Studio's relay (DF-8b) on the same handler: an edit's ops may be up to 32 KiB.
    route
        .any("/api/eachform/orgs/{org}/studio/{*rest}", eachform_host::handle)
        .middleware(LimitBody::bytes(eachform_host::MAX_STUDIO_BODY_BYTES))
        .without_middleware::<PreventRequestForgery>();

    route.middleware(Authenticate).group(|route| {
        route.post("/logout", sessions::destroy);
        route.get("/invitations/{token}/sign-in", invitation_sign_ins::show);
        route.post("/invitations/{token}/acceptance", invitation_acceptances::store);
        route.get("/dashboard", dashboard::show);
        route.get("/organizations/{organization}", organizations::show_by_id);

        // The management UI. Every handler resolves the organization through the signed-in
        // user's membership (404 otherwise) and authorizes through the domain services.
        route.prefix("/orgs/{org}").group(|route| {
            route.get("/", organizations::show);
            route.post("/applications", applications::store);
            route.get("/members", members::index);
            route.post("/members", members::store);
            route.put("/members/{membership}", members::update);
            route.delete("/members/{membership}", members::destroy);
            route.delete("/invitations/{invitation}", member_invitations::destroy);
            route.get("/tokens", tokens::index);
            route.post("/tokens", tokens::store);
            route.delete("/credentials/{credential}", credentials::destroy);
            route.get("/audit", audit_events::index);
            // Studio's page mode (DF-8b: 404 unless Studio is on and the member may use it).
            route.get("/customize", customizations::show);
            // Feature pages (custom.page): one catch-all, resolved by the SDK (D7: 404 when off).
            route.get("/custom/{*path}", custom_pages::show);

            route.prefix("/apps/{app}").group(|route| {
                route.get("/", applications::show);
                route.get("/reviews", reviews::index);
                route.get("/features", features::index);
                route.get("/activity", activity::index);
                route.get("/environments", environments::index);
                route.post("/environments", environments::store);
                route.get("/builds/{build}", builds::show);
                route.post("/builds/{build}/approval", build_approvals::store);
                route.get("/artifacts/{digest}/preview", artifact_previews::show);

                route.prefix("/environments/{environment}").group(|route| {
                    route.get("/", environments::show);
                    route.put("/lease", environment_leases::update);
                    route.post("/tenants", tenants::store);
                    route.put("/tenants/studio-eligibility", studio_eligibility::update);
                    route.put("/tenants/{tenant}/name", tenant_names::update);
                    route.get("/credentials", runtime_credentials::index);
                    route.post("/credentials", runtime_credentials::store);
                    route.get("/guide", integration_guides::show);
                    route.get("/contracts", contracts::index);
                    route.post("/contracts", contracts::store);
                    route.get("/contracts/{digest}", contracts::show);
                    route.post("/contracts/{digest}/activation", contract_activations::store);
                    route.post("/fixture-checks", fixture_checks::store);
                    route.get("/reviews/{id}", reviews::show);
                    route.post("/reviews/{id}/approval", review_approvals::store);
                    route.post("/reviews/{id}/refusal", review_refusals::store);
                    route.get("/decisions/{id}", decisions::show);
                    route.get("/policy", policies::show);
                    route.put("/policy", policies::update);
                    route.post("/policy/simulation", policy_simulations::store);
                    route.get("/installations", installations::index);
                    route.put("/installations/{tenant}/{feature}", installations::update);
                    route.post(
                        "/installations/{tenant}/{feature}/disable",
                        installation_disables::store,
                    );
                    route.post("/installations/{tenant}/{feature}/enable", installation_enables::store);
                    route.post(
                        "/installations/{tenant}/{feature}/rollback",
                        installation_rollbacks::store,
                    );
                });

                route.prefix("/features/{feature}").group(|route| {
                    route.get("/", features::show);
                    route
                        .post("/drafts", drafts::store)
                        .middleware(LimitBody::bytes(MAX_BUNDLE_BODY_BYTES));
                    route.get("/drafts/{revision}", drafts::show);
                    route.get("/drafts/{revision}/diff", draft_diffs::show);
                    route.get("/drafts/{revision}/preview", draft_previews::show);
                    route.post("/drafts/{revision}/builds", builds::store);
                });
            });
        });
    });

    route.fallback(async || laravel::abort(404));
}
