//! How far a new environment is from serving features, as the short checklist the application's
//! overview shows: the host's contract, its capability catalog, a publish policy someone chose,
//! and a mapped tenant. Read-only; each step is done when its record exists.

use serde::Serialize;

use crate::actions::{catalogs, contracts};
use crate::models::{Environment, ExternalTenant, PublishPolicyRevision};

/// One environment's checklist, in the order the steps are taken.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    pub environment: String,
    pub is_test: bool,
    pub contract: bool,
    pub catalog: bool,
    /// A person saved a policy (the review-everything revision a new environment starts with
    /// does not count, even though it is safe).
    pub policy: bool,
    pub tenant: bool,
}

impl Setup {
    pub const fn complete(&self) -> bool {
        self.contract && self.catalog && self.policy && self.tenant
    }
}

pub async fn of(environment: &Environment) -> laravel::Result<Setup> {
    let contract = contracts::active(environment).await?;
    let catalog = match &contract {
        Some(contract) => catalogs::latest_for_contract(environment, &contract.digest)
            .await?
            .is_some(),
        None => false,
    };
    let policy = PublishPolicyRevision::query()
        .filter(
            PublishPolicyRevision::environment_id.eq(environment.id) & PublishPolicyRevision::authored_by.is_not_null(),
        )
        .count()
        .await?
        > 0;
    let tenant = ExternalTenant::query()
        .filter(ExternalTenant::environment_id.eq(environment.id))
        .count()
        .await?
        > 0;
    Ok(Setup {
        environment: environment.name.clone(),
        is_test: environment.is_test,
        contract: contract.is_some(),
        catalog,
        policy,
        tenant,
    })
}

/// The checklists of the environments still being set up.
pub async fn unfinished(environments: &[Environment]) -> laravel::Result<Vec<Setup>> {
    let mut setups = Vec::new();
    for environment in environments {
        let setup = of(environment).await?;
        if !setup.complete() {
            setups.push(setup);
        }
    }
    Ok(setups)
}
