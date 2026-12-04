//! The guards enforced for one tenant and hook, and the guard set they form (ADR-0021).

use eachform_protocol::attestation::GuardSetMember;
use eachform_protocol::semver;

use super::{Installation, Installations};
use crate::sandbox::GuardModule;

impl Installations {
    /// The guards to evaluate for `tenant` on `hook` at `hook_version` (as [`Self::guards`]),
    /// without the installations `skip` removes (the kill switch's effective disables), with the
    /// guard set they form: one member per feature whose guard runs, named by the exact artifact
    /// ([`Installation::artifact`]).
    pub fn enforced_guards(
        &self,
        tenant: &str,
        hook: &str,
        hook_version: &str,
        skip: impl Fn(&Installation) -> bool,
    ) -> (Vec<GuardModule>, Vec<GuardSetMember>) {
        let mut modules = Vec::new();
        let mut members = Vec::new();
        for install in self.installations(tenant) {
            let admits = install
                .manifest()
                .requires
                .hooks
                .get(hook)
                .is_some_and(|range| semver::satisfies(range, hook_version));
            if !admits || skip(install) {
                continue;
            }
            if let Some(module) = install.feature.guards.get(hook) {
                modules.push(module.clone());
                members.push(GuardSetMember {
                    feature: install.feature_id().to_owned(),
                    artifact: install.artifact().to_owned(),
                });
            }
        }
        (modules, members)
    }
}
