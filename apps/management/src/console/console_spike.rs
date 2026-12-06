//! `eachform:console-spike-setup` (DF-1 spike): makes this control plane the Console's own
//! provider. The organization `eachform` (Eachform, owner `owner@eachform.test`) gets the app
//! `console` with a test environment `development`, the organization named by `--tenant-org` is
//! mapped into it as an `ExternalTenant` (its UUID, the Console's `tenantId`), and the tokens a
//! runtime, the CLI and a build worker need are printed as one JSON line. Everything goes through
//! `eachform:seed-dev --app`'s path (`seed_dev_app`), so through the Console's own actions.
//! Development only. DF-7's `console:setup` replaces it.

use laravel::console::{Console, command};
use laravel::model::create;

use crate::actions::access::Member;
use crate::console::seed_dev_app::{self, Target};
use crate::models::{Membership, Organization, Role, User};

const PROVIDER: &str = "eachform";
const OWNER: &str = "owner@eachform.test";
const PASSWORD: &str = "password";

/// Set up the Console as a host of its own control plane (DF-1 spike, development only).
#[command("eachform:console-spike-setup")]
pub async fn console_spike_setup(
    /// The slug of the customer organization to map as the Console's tenant.
    #[arg(long)]
    tenant_org: String,
    console: &mut Console,
) -> laravel::Result<u8> {
    if laravel::config().app.env.is_production() {
        console.error("Refusing to set up the DF-1 spike in production.");
        return Ok(1);
    }
    let Some(tenant) = Organization::first_where(Organization::slug.eq(tenant_org.as_str())).await? else {
        console.error(format!(
            "No organization `{tenant_org}`: run `eachform:seed-dev` first."
        ));
        return Ok(1);
    };
    let provider = match Organization::first_where(Organization::slug.eq(PROVIDER)).await? {
        Some(organization) => organization,
        None => {
            create!(Organization {
                name: "Eachform",
                slug: PROVIDER
            })
            .await?
        }
    };
    let owner = owner(&provider).await?;
    let target = Target {
        app: "console".to_owned(),
        environment: "development".to_owned(),
        tenant: Some(tenant.id.to_string()),
        lease_seconds: 86_400,
        runtime_credential: true,
        studio_broker: false,
        cli_token: true,
        build_worker: true,
        json: true,
    };
    seed_dev_app::seed(console, &provider, &owner, OWNER, &target).await
}

async fn owner(organization: &Organization) -> laravel::Result<Member> {
    let user = match User::first_where(User::email.eq(OWNER)).await? {
        Some(user) => user,
        None => {
            create!(User {
                name: "Eachform owner",
                email: OWNER,
                email_verified_at: laravel::now(),
                password: PASSWORD,
            })
            .await?
        }
    };
    let exists = Membership::query()
        .filter(Membership::organization_id.eq(organization.id) & Membership::user_id.eq(user.id))
        .exists()
        .await?;
    if !exists {
        create!(Membership {
            organization_id: organization.id,
            user_id: user.id,
            role: Role::Owner,
        })
        .await?;
    }
    Member::of(&user, organization.id).await
}
