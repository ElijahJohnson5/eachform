//! Machine API handlers (`/api/v1`). Each resolves its caller through `crate::http::api` and
//! delegates to the domain actions, which own authorization and state changes.

pub mod apps;
pub mod build_approvals;
pub mod build_evidence;
pub mod build_worker;
pub mod builds;
pub mod catalogs;
pub mod contract_activations;
pub mod contracts;
pub mod drafts;
pub mod environments;
pub mod guard_rollouts;
pub mod guard_suites;
pub mod installation_checks;
pub mod installation_disables;
pub mod installation_enables;
pub mod installation_rollbacks;
pub mod installations;
pub mod me;
pub mod publication_decisions;
pub mod publication_requests;
pub mod publish_policies;
pub mod publish_policy_simulations;
pub mod review_approvals;
pub mod review_refusals;
pub mod reviews;
pub mod runtime;
pub mod studio;
pub mod studio_candidates;
pub mod studio_conversations;
pub mod studio_publishing;
pub mod studio_turn_cancellations;
pub mod studio_turns;
pub mod tenants;
