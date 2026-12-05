//! The `publish-policy` document (ADR-0027): typed view and semantic checks.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::documents::Document;
use crate::types::WireDocument;

/// Publish policy format version.
pub const PUBLISH_POLICY_VERSION: u32 = 1;

/// A decision, from least to most strict (`Ord` follows strictness).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    /// Goes live without a provider person.
    Permit,
    /// Waits for a provider review.
    Review,
    /// Refused.
    Deny,
}

impl Outcome {
    /// `permit`, `review` or `deny`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Permit => "permit",
            Self::Review => "review",
            Self::Deny => "deny",
        }
    }
}

/// A provider's publish policy for one environment (`publish-policy`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PublishPolicy {
    /// Format version (1).
    pub policy_version: u32,
    /// The preset it started from, or `custom`.
    pub preset: Preset,
    /// Which tenants may be permitted automatically.
    pub tenants: PolicyTenants,
    /// Who may press Publish (`host-decides`).
    pub publishers: Publishers,
    /// Ordered rules; the first match decides a fact.
    pub rules: Vec<PolicyRule>,
    /// The outcome of a fact no rule matches.
    pub default: Outcome,
    /// Caps and the automatic publication rate.
    pub limits: PolicyLimits,
    /// The least strict outcome of each floor.
    pub floors: PolicyFloors,
    /// Studio's preview data setting (E4); `live-read-only` when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<PolicyPreview>,
}

impl WireDocument for PublishPolicy {
    const DOCUMENT: Document = Document::PublishPolicy;
}

/// The preset a policy started from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Preset {
    /// Every change waits for review (the behavior before publish policies).
    ReviewEverything,
    /// Plan §6.3: presentation, own data, authorable reads and listed actions go live.
    Recommended,
    /// Everything but the floors goes live.
    Open,
    /// Edited by the provider.
    Custom,
}

impl Preset {
    /// The preset's name in documents.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReviewEverything => "review-everything",
            Self::Recommended => "recommended",
            Self::Open => "open",
            Self::Custom => "custom",
        }
    }
}

/// `publishers`: the host decides who may publish.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Publishers {
    /// The host's `canPublish` gates the Publish button.
    #[serde(rename = "host-decides")]
    HostDecides,
}

/// `tenants`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyTenants {
    /// Which tenants may be permitted automatically.
    pub auto_publish: AutoPublish,
}

/// `tenants.autoPublish`: `"all"`, `{"only": [...]}` or `{"except": [...]}` (external ids).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AutoPublish {
    /// Every tenant.
    All(AllTenants),
    /// Only these tenants.
    Only {
        /// External tenant ids.
        only: Vec<String>,
    },
    /// Every tenant but these.
    Except {
        /// External tenant ids.
        except: Vec<String>,
    },
}

/// The `"all"` literal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AllTenants {
    /// `"all"`.
    #[serde(rename = "all")]
    All,
}

impl AutoPublish {
    /// Whether `tenant` (an external tenant id) may be permitted automatically.
    #[must_use]
    pub fn admits(&self, tenant: &str) -> bool {
        match self {
            Self::All(_) => true,
            Self::Only { only } => only.iter().any(|id| id == tenant),
            Self::Except { except } => !except.iter().any(|id| id == tenant),
        }
    }
}

/// One rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyRule {
    /// Unique id; decisions cite it.
    pub id: String,
    /// What the rule is for, for people.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Which facts it matches.
    pub when: PolicyMatch,
    /// Their outcome.
    pub then: Outcome,
}

/// A rule's `when`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyMatch {
    /// One fact kind or several.
    pub fact: FactKinds,
    /// Audience facts: whether every role is one the surface admits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub within_surface: Option<bool>,
    /// Page and audience facts: one of these page surfaces.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<Vec<String>>,
    /// `action.use`: one of these actions.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<Vec<String>>,
    /// `resource.read`: one of these resources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<Vec<String>>,
    /// Guard facts: one of these hooks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hook: Option<Vec<String>>,
    /// `unclassified`: one of these reason codes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<Vec<String>>,
}

/// `when.fact`: one kind or a list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FactKinds {
    /// One fact kind.
    One(String),
    /// Several fact kinds.
    Many(Vec<String>),
}

impl FactKinds {
    /// The kinds, as a slice.
    #[must_use]
    pub fn kinds(&self) -> &[String] {
        match self {
            Self::One(kind) => std::slice::from_ref(kind),
            Self::Many(kinds) => kinds,
        }
    }

    /// Whether `kind` is one of them.
    #[must_use]
    pub fn contains(&self, kind: &str) -> bool {
        self.kinds().iter().any(|known| known == kind)
    }
}

/// `limits`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyLimits {
    /// Pages per tenant, across its installed features.
    pub pages_per_tenant: u32,
    /// Collections per tenant, across its installed features.
    pub collections_per_tenant: u32,
    /// Automatic publications per tenant and hour.
    pub auto_publishes_per_hour: u32,
}

/// `floors`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyFloors {
    /// Guard facts and guard-bearing revisions.
    pub guard: Outcome,
    /// `region.replace` facts.
    #[serde(rename = "region.replace")]
    pub region_replace: Outcome,
    /// `unclassified` facts.
    pub unclassified: Outcome,
    /// `schema.breaking` facts.
    #[serde(rename = "schema.breaking")]
    pub schema_breaking: Outcome,
    /// Caps passed.
    #[serde(rename = "limits.exceeded")]
    pub limits_exceeded: Outcome,
}

/// The floors no document can loosen (plan §6.3).
pub const MANDATORY_FLOORS: PolicyFloors = PolicyFloors {
    guard: Outcome::Review,
    region_replace: Outcome::Review,
    unclassified: Outcome::Review,
    schema_breaking: Outcome::Deny,
    limits_exceeded: Outcome::Deny,
};

impl PolicyFloors {
    /// Each floor at least as strict as [`MANDATORY_FLOORS`] (the evaluator's view, whatever a
    /// document says).
    #[must_use]
    pub fn at_least_mandatory(self) -> Self {
        Self {
            guard: self.guard.max(MANDATORY_FLOORS.guard),
            region_replace: self.region_replace.max(MANDATORY_FLOORS.region_replace),
            unclassified: self.unclassified.max(MANDATORY_FLOORS.unclassified),
            schema_breaking: self.schema_breaking.max(MANDATORY_FLOORS.schema_breaking),
            limits_exceeded: self.limits_exceeded.max(MANDATORY_FLOORS.limits_exceeded),
        }
    }
}

/// `preview`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyPreview {
    /// What Studio previews render.
    pub data: PreviewData,
}

/// `preview.data`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PreviewData {
    /// The host's live data, read under the admin's own authority (the default).
    LiveReadOnly,
    /// The provider's synthetic fixtures.
    Synthetic,
}

/// Which fact kinds carry each matcher field.
const MATCHER_FIELDS: [(&str, &[&str]); 6] = [
    (
        "withinSurface",
        &["audience.initial", "audience.widened", "audience.narrowed"],
    ),
    (
        "surface",
        &[
            "page.added",
            "audience.initial",
            "audience.widened",
            "audience.narrowed",
        ],
    ),
    ("action", &["action.use"]),
    ("resource", &["resource.read"]),
    ("hook", &["guard.added", "guard.changed", "guard.removed"]),
    ("reason", &["unclassified"]),
];

/// Semantic checks of a schema-valid `publish-policy` value: unique rule ids, and matcher fields
/// only on rules whose every fact kind carries them (a field that can never match is a mistake
/// the provider should see, not a rule that silently never applies).
pub(crate) fn check_publish_policy(value: &Value) -> Result<(), String> {
    let rules = value["rules"].as_array().map_or(&[][..], Vec::as_slice);
    let mut ids = BTreeSet::new();
    for rule in rules {
        let id = rule["id"].as_str().unwrap_or_default();
        if !ids.insert(id) {
            return Err(format!("rule id `{id}` appears more than once"));
        }
        let when = &rule["when"];
        let kinds: Vec<&str> = match &when["fact"] {
            Value::String(kind) => vec![kind.as_str()],
            Value::Array(kinds) => kinds.iter().filter_map(Value::as_str).collect(),
            _ => Vec::new(),
        };
        for (field, carriers) in MATCHER_FIELDS {
            if when.get(field).is_none() {
                continue;
            }
            if let Some(kind) = kinds.iter().find(|kind| !carriers.contains(kind)) {
                return Err(format!(
                    "rule `{id}`: `{field}` never matches a `{kind}` fact"
                ));
            }
        }
    }
    Ok(())
}
