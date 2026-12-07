use laravel::foundation::ApplicationBuilder;
use laravel::prelude::*;
use laravel::{Application, inertia, model};

use crate::config::console_features::{ConsoleFeatures, Switch};
use crate::config::registry::Registry;
use crate::eachform::guards::GuardRefused;
use crate::eachform::host::{self as console_host, ConsoleHost};
use crate::http::middleware::{HandleInertiaRequests, example_middleware};
use crate::models::User;
use crate::routes;
use crate::services::signer;
use crate::support::errors::{PreconditionFailed, Refusal, RegistryError, not_found_body};

pub fn configure() -> ApplicationBuilder {
    crate::tls::install_crypto_provider();

    Application::configure()
        .with_migrations(laravel::db::migrations!("database/migrations"))
        .with_schema(laravel::db::schema!("database/schema"))
        .with_services(|app| {
            app.singleton(async |app| signer::from_config(app.config().section::<Registry>()));
            app.singleton(async |app| console_host::from_config(app.config().section::<ConsoleFeatures>()));
        })
        // Anything that signs checks its key, certificate and trust root at startup: a broken
        // signing configuration stops the app instead of failing the first approval.
        .booted(async |app| {
            if signer::is_configured(app.config().section::<Registry>()) {
                app.resolve::<signer::OnlineSigner>().await?;
            }
            // The Console's own features (D7): unset builds nothing; on builds and checks the SDK,
            // so a half-configured setup stops the app here; an invalid value stops it too.
            let console_features = app.config().section::<ConsoleFeatures>();
            let switch = console_features.switch().map_err(RegistryError::invalid)?;
            if switch == Switch::On {
                app.resolve::<ConsoleHost>().await?;
            }
            console_host::record_switch(console_features).await;
            laravel::Result::Ok(())
        })
        .with_auth(|auth, _| {
            auth.session::<model::Users<User>>();
        })
        .with_routing(|routing, _| {
            routing
                .web(routes::web::routes)
                .api(routes::api::routes)
                .channels(routes::channels::routes)
                .health("/up");
        })
        // API 404s say what is missing (`{"error":"not_found","resource":"app"}`); web pages keep
        // the plain error page.
        .with_errors(|errors, _| {
            errors.render(|error: &RegistryError, request, status| {
                if !request.path().starts_with("/api/") {
                    return None;
                }
                let body = not_found_body(error)?;
                Some((status, Json(body)).into_response())
            });
            errors.render(|error: &Refusal, request, status| {
                if !request.path().starts_with("/api/") {
                    return None;
                }
                let body = serde_json::json!({
                    "message": error.message,
                    "code": error.code,
                    "details": error.details,
                });
                Some((status, Json(body)).into_response())
            });
            errors.render(|error: &GuardRefused, request, status| {
                if !request.path().starts_with("/api/") {
                    return None;
                }
                let problem = error.problem();
                let body = serde_json::json!({
                    "message": problem.message,
                    "code": problem.code,
                    "details": problem.details,
                });
                Some((status, Json(body)).into_response())
            });
            errors.render(|error: &PreconditionFailed, request, status| {
                if !request.path().starts_with("/api/") {
                    return None;
                }
                let body = serde_json::json!({
                    "message": error.message,
                    "code": error.code,
                    "details": error.details,
                });
                Some((status, Json(body)).into_response())
            });
        })
        .with_middleware(|middleware, _| {
            middleware.web(|web| {
                web.append(inertia::middleware(HandleInertiaRequests))
                    .append(example_middleware);
            });
        })
}

pub fn create() -> Application {
    configure().create()
}
