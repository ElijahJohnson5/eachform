//! Change facts (ADR-0027): what publishing a built revision actually changes for one tenant,
//! derived only from the installed and candidate artifacts, the active contract and the
//! capability catalog. Pure and deterministic: equal inputs give an equal document and digest.
//!
//! Rules (the ADR has the reasoning):
//!
//! - Every artifact difference becomes a fact; one the deriver does not recognize is
//!   `unclassified`, never dropped.
//! - A page whose reads, writes, triggers and shown record fields (its [`signature`]) are
//!   unchanged changed only in presentation. When a page's signature changes, its other edits
//!   are reported with the facts that changed it (the new action, the new field, ...), which
//!   name the page.
//! - Storage facts follow the protocol's collection compatibility check, which is what storage
//!   enforces: a change it refuses is `schema.breaking` (a restore to an older schema too: the
//!   v1 storage does not keep fields an older schema lacks, see ADR-0027).
//! - A restore is derived like a publish, from the installed revision to the target.

mod boards;
mod manifest;
mod navigation;
mod pages;
mod regions;
mod signature;
mod storage;
mod types;

use std::collections::BTreeMap;
use std::fmt;

use serde_json::Value;

pub use navigation::slug_words;
pub(crate) use types::check_change_facts;
pub use types::{
    AddedChoices, AudienceChange, BlockLabel, CHANGE_FACTS_VERSION, CapabilityUse, ChangeFacts,
    FACT_KINDS, Fact, GuardChange, MenuEntryLabel, MenuFactLink, MenuRename, MenuSketchItem,
    NavigationArrange, NavigationHide, PresentationChange, RegionCell, RegionChange, RegionContent,
    RegionReplace, Reserved, RevisionRef, SchemaIssue,
};

use crate::canonical::{canonical_json, digest_json};
use crate::types::{
    CapabilityCatalog, ContractBundle, FeatureManifest, FeaturePage, FeatureStorage,
};
use signature::Signature;

/// Why change facts could not be derived. Callers fail closed on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChangeFactsError(String);

impl ChangeFactsError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self(message.into())
    }
}

impl fmt::Display for ChangeFactsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "change facts: {}", self.0)
    }
}

impl std::error::Error for ChangeFactsError {}

/// The contents of one built revision, as stored in its artifact.
#[derive(Debug, Clone, Copy)]
pub struct Revision<'a> {
    /// The canonical manifest.
    pub manifest: &'a Value,
    /// Each page's UI tree, by page id (exactly the manifest's pages).
    pub pages: &'a BTreeMap<String, Value>,
    /// Each slot's UI tree, by slot (exactly the manifest's `ui`; region layouts, ADR-0031).
    pub ui: &'a BTreeMap<String, Value>,
    /// The storage document, when the manifest declares one.
    pub storage: Option<&'a Value>,
}

/// What the facts are derived with besides the two revisions.
#[derive(Debug, Clone, Copy)]
pub struct Authority<'a> {
    /// The environment's active contract bundle.
    pub contract: &'a Value,
    /// The capability catalog (derived from that contract).
    pub catalog: &'a Value,
}

/// One revision, parsed: manifest, pages with their signatures, storage.
struct Side {
    manifest: FeatureManifest,
    reference: RevisionRef,
    pages: BTreeMap<String, PageView>,
    /// Slot trees as stored, by slot.
    ui: BTreeMap<String, Value>,
    storage: FeatureStorage,
}

/// One page: its manifest entry, its tree as stored and its signature.
struct PageView {
    meta: FeaturePage,
    tree: Value,
    signature: Signature,
}

/// The parsed contract and catalog.
struct Context {
    contract: ContractBundle,
    catalog: CapabilityCatalog,
}

fn digest_of(value: &Value) -> Result<String, ChangeFactsError> {
    digest_json(value)
        .map(|digest| digest.as_str().to_owned())
        .map_err(|err| ChangeFactsError::new(err.to_string()))
}

fn parse<T: serde::de::DeserializeOwned>(what: &str, value: &Value) -> Result<T, ChangeFactsError> {
    serde_json::from_value(value.clone())
        .map_err(|err| ChangeFactsError::new(format!("{what}: {err}")))
}

fn side(revision: Revision<'_>) -> Result<Side, ChangeFactsError> {
    let manifest: FeatureManifest = parse("manifest", revision.manifest)?;
    if revision.pages.keys().ne(manifest.pages.keys()) {
        return Err(ChangeFactsError::new(
            "the page trees are not exactly the manifest's pages",
        ));
    }
    if revision.ui.keys().ne(manifest.ui.keys()) {
        return Err(ChangeFactsError::new(
            "the slot trees are not exactly the manifest's `ui`",
        ));
    }
    let mut pages = BTreeMap::new();
    for (id, meta) in &manifest.pages {
        let tree = revision.pages.get(id).cloned().unwrap_or(Value::Null);
        let typed = signature::parse_tree(id, &tree)?;
        let signature = signature::signature(&typed, &tree)?;
        pages.insert(
            id.clone(),
            PageView {
                meta: meta.clone(),
                tree,
                signature,
            },
        );
    }
    let storage = match (&manifest.storage, revision.storage) {
        (Some(_), Some(value)) => parse("storage", value)?,
        (None, None) => FeatureStorage {
            protocol: 1,
            collections: BTreeMap::new(),
        },
        _ => {
            return Err(ChangeFactsError::new(
                "the storage document does not match the manifest's `storage`",
            ));
        }
    };
    let reference = RevisionRef {
        version: manifest.version.clone(),
        manifest: digest_of(revision.manifest)?,
    };
    Ok(Side {
        manifest,
        reference,
        pages,
        ui: revision.ui.clone(),
        storage,
    })
}

/// Derives the change facts of publishing (or restoring) `candidate` for a tenant that has
/// `installed` (`None`: nothing installed).
///
/// # Errors
///
/// [`ChangeFactsError`] when an input is not what a verified artifact, contract or catalog
/// contains (the caller fails closed): a document that does not parse, page trees that are not
/// the manifest's pages, another feature, or a catalog derived from another contract.
pub fn derive_change_facts(
    installed: Option<Revision<'_>>,
    candidate: Revision<'_>,
    authority: Authority<'_>,
) -> Result<ChangeFacts, ChangeFactsError> {
    let contract_digest = digest_of(authority.contract)?;
    let context = Context {
        contract: parse("contract", authority.contract)?,
        catalog: parse("catalog", authority.catalog)?,
    };
    if context.catalog.contract != contract_digest {
        return Err(ChangeFactsError::new(
            "the catalog was derived from another contract than the active one",
        ));
    }
    let candidate = side(candidate)?;
    let installed = installed.map(side).transpose()?;
    if let Some(installed) = &installed
        && installed.manifest.id != candidate.manifest.id
    {
        return Err(ChangeFactsError::new(
            "the revisions are of different features",
        ));
    }

    let mut facts = Vec::new();
    if installed.is_none() {
        facts.push(Fact::FeatureAdded {
            feature: candidate.manifest.id.clone(),
            version: candidate.manifest.version.clone(),
        });
    }
    let empty = empty_side(&candidate.manifest.id);
    let before = installed.as_ref().unwrap_or(&empty);
    let schema = storage::facts(before, &candidate, &mut facts);
    let operations = storage::operation_facts(before, &candidate, &mut facts);
    let requires = manifest::facts(
        before,
        &candidate,
        installed.is_some(),
        &context,
        &mut facts,
    );
    pages::facts(
        before,
        &candidate,
        &pages::Changes {
            schema: &schema,
            operations: &operations,
            requires: &requires,
        },
        &context,
        &mut facts,
    );
    regions::facts(before, &candidate, &context, &mut facts);
    navigation::facts(before, &candidate, &context, &mut facts);
    facts.push(Fact::Limits {
        pages: count(candidate.pages.len()),
        collections: count(candidate.storage.collections.len()),
    });

    let mut keyed = Vec::with_capacity(facts.len());
    for fact in facts {
        let key = canonical_json(&fact).map_err(|err| ChangeFactsError::new(err.to_string()))?;
        keyed.push(((fact.order(), fact.subject(), key), fact));
    }
    keyed.sort_by(|a, b| a.0.cmp(&b.0));
    keyed.dedup_by(|a, b| a.0 == b.0);
    Ok(ChangeFacts {
        change_facts: CHANGE_FACTS_VERSION,
        feature: candidate.manifest.id.clone(),
        installed: installed.map(|side| side.reference),
        candidate: candidate.reference,
        contract: contract_digest,
        catalog: digest_of(authority.catalog)?,
        facts: keyed.into_iter().map(|(_, fact)| fact).collect(),
    })
}

fn count(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

/// An installed side with nothing in it, for a first publish.
fn empty_side(feature: &str) -> Side {
    Side {
        manifest: FeatureManifest {
            protocol: 1,
            id: feature.to_owned(),
            version: "0.0.0".to_owned(),
            description: None,
            requires: crate::types::FeatureRequirements {
                slots: BTreeMap::new(),
                resources: BTreeMap::new(),
                actions: BTreeMap::new(),
                hooks: BTreeMap::new(),
                components: BTreeMap::new(),
                page_surfaces: BTreeMap::new(),
            },
            permissions: Vec::new(),
            ui: BTreeMap::new(),
            logic: BTreeMap::new(),
            pages: BTreeMap::new(),
            storage: None,
            tests: None,
        },
        reference: RevisionRef {
            version: "0.0.0".to_owned(),
            manifest: String::new(),
        },
        pages: BTreeMap::new(),
        ui: BTreeMap::new(),
        storage: FeatureStorage {
            protocol: 1,
            collections: BTreeMap::new(),
        },
    }
}

/// The digest of a change facts document: sha256 of its RFC 8785 canonical JSON.
///
/// # Errors
///
/// When the document cannot be canonicalized (it always can).
pub fn change_facts_digest(facts: &ChangeFacts) -> Result<String, ChangeFactsError> {
    digest_json(facts)
        .map(|digest| digest.as_str().to_owned())
        .map_err(|err| ChangeFactsError::new(err.to_string()))
}
