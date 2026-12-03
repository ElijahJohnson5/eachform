use laravel::foundation::ApplicationBuilder;
use laravel::{Application, inertia, model};

use crate::config::registry::Registry;
use crate::http::middleware::{HandleInertiaRequests, example_middleware};
use crate::models::User;
use crate::routes;
use crate::services::signer;

pub fn configure() -> ApplicationBuilder {
    crate::tls::install_crypto_provider();

    Application::configure()
        .with_migrations(laravel::db::migrations!("database/migrations"))
        .with_schema(laravel::db::schema!("database/schema"))
        .with_services(|app| {
            app.singleton(async |app| signer::from_config(app.config().section::<Registry>()));
        })
        // Anything that signs checks its key, certificate and trust root at startup: a broken
        // signing configuration stops the app instead of failing the first approval.
        .booted(async |app| {
            if signer::is_configured(app.config().section::<Registry>()) {
                app.resolve::<signer::OnlineSigner>().await?;
            }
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
