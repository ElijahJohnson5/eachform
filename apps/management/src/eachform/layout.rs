//! What the Console's own pages ask the SDK on the server: the main menu for the rail and the
//! overview region. Both are presentation and both fall back: with features off there is
//! nothing to ask, and any failure (the runtime down, a bad profile or layout, a host bug) is
//! the Console's own default. The answers are plain JSON for Inertia props.

use eachform_server::{NavigationMenu, RegionResolution};
use serde_json::{Map, Value};

use crate::actions::access::Member;
use crate::config::console_features::ConsoleFeatures;
use crate::eachform::context::{membership, resolved};
use crate::eachform::host;
use crate::models::{Organization, User};

/// The main menu's name in the contract.
pub const MENU: &str = "console.main";
/// The overview's region.
pub const OVERVIEW: &str = "overview.main";

fn features_on() -> bool {
    laravel::config().section::<ConsoleFeatures>().is_on()
}

/// The organization's main menu for `user`, arranged by its profile; `None` (the rail's own
/// default) with features off, for a non-member, or on any failure.
pub async fn menu(user: &User, organization: &str) -> Option<NavigationMenu> {
    if !features_on() {
        return None;
    }
    let (member, organization) = match membership(user, organization).await {
        Ok(Some(found)) => found,
        Ok(None) => return None,
        Err(error) => {
            tracing::warn!(target: "eachform.console", error = %error, "the main menu shows its default");
            return None;
        }
    };
    let console = host::resolve().await.ok()?;
    let resolved = resolved(member, organization);
    match console
        .server
        .resolve_navigation(Some(&resolved), Some(MENU), false)
        .await
    {
        Ok(menu) => Some(menu),
        Err(error) => {
            tracing::error!(target: "eachform.console", error = %error, "the main menu is not registered");
            None
        }
    }
}

/// The overview region of `app` for a member; `None` (the overview's own default) with features
/// off or on a host error. Runtime and tenant failures are the SDK's `default` resolution.
pub async fn overview(member: &Member, organization: &Organization, app: &str) -> Option<RegionResolution> {
    if !features_on() {
        return None;
    }
    let console = host::resolve().await.ok()?;
    let resolved = resolved(member.clone(), organization.clone());
    let mut context = Map::new();
    context.insert("app".to_owned(), Value::String(app.to_owned()));
    match console.server.resolve_region(Some(&resolved), OVERVIEW, &context).await {
        Ok(region) => Some(region),
        Err(error) => {
            tracing::error!(target: "eachform.console", error = %error, "the overview region is not registered");
            None
        }
    }
}
