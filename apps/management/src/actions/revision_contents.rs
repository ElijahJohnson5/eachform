//! What a built revision contains, read back from its artifact files: the manifest, each page with
//! its UI tree, its slot panels' trees (a replaceable region's layout is one, ADR-0031), the
//! storage declaration, and the record operations its pages and panels need. Used by the Studio
//! preview and review, by publication requests (the proposed grants) and by the Console's
//! page preview. Nothing here is trusted beyond the artifact the build worker verified.

use std::collections::{BTreeMap, BTreeSet};

use eachform_protocol::{
    FeatureManifest, FeaturePage, FeatureStorage, RecordOperation, SubmitStep, TreeTrigger, UiTree,
};
use serde_json::Value;

use crate::actions::{installation_history, releases};
use crate::models::Artifact;
use crate::support::errors::RegistryError;
use crate::support::json;
use crate::support::names::{CollectionOperations, Names};

/// UI trees are bounded by the protocol; this only caps what management decodes per page.
const MAX_TREE_BYTES: usize = 256 * 1024;

/// The record operations one UI tree performs, per collection it names, exactly as the runtime
/// derives them when it loads a panel or page (`check_references` in `crates/runtime`): reads for
/// record sources, lists for queries, updates and creates for record forms, transitions for
/// transition steps and board moves.
pub fn tree_operations(tree: &Value) -> laravel::Result<BTreeMap<String, BTreeSet<RecordOperation>>> {
    let bytes = serde_json::to_vec(tree)?;
    let tree: UiTree = json::document(&bytes, MAX_TREE_BYTES)?;
    let mut operations: BTreeMap<String, BTreeSet<RecordOperation>> = BTreeMap::new();
    let mut add = |collection: &str, operation: RecordOperation| {
        operations.entry(collection.to_owned()).or_default().insert(operation);
    };
    for locator in tree.records.values() {
        add(&locator.collection, RecordOperation::Read);
    }
    for query in tree.queries.values() {
        add(&query.collection, RecordOperation::List);
    }
    for trigger in tree.triggers() {
        let TreeTrigger::Form { submit, .. } = trigger else {
            continue;
        };
        if let Some(target) = &submit.save_record {
            add(&target.collection, RecordOperation::Update);
        }
        if let Some(create) = &submit.create_record {
            add(&create.collection, RecordOperation::Create);
        }
        for step in submit.steps.iter().flatten() {
            if let SubmitStep::Transition(step) = step
                && let Some(locator) = tree.records.get(&step.transition.record)
            {
                add(&locator.collection, RecordOperation::Transition);
            }
        }
    }
    // A board's moves (ADR-0038) transition records of its query's collection.
    for collection in tree.board_transitions() {
        add(collection, RecordOperation::Transition);
    }
    Ok(operations)
}

/// One page of a revision: the manifest entry and its tree (as stored).
#[derive(Debug, Clone)]
pub struct RevisionPage {
    pub id: String,
    pub page: FeaturePage,
    pub tree: Value,
}

#[derive(Debug, Clone)]
pub struct RevisionContents {
    pub manifest: FeatureManifest,
    pub pages: Vec<RevisionPage>,
    /// The trees of its slot panels (manifest `ui`, region layouts included), by slot name.
    pub panels: Vec<(String, Value)>,
    pub storage: Option<FeatureStorage>,
    pub storage_document: Option<Value>,
}

/// Reads a built artifact's manifest, pages and storage.
pub async fn load(artifact: &Artifact) -> laravel::Result<RevisionContents> {
    let manifest: FeatureManifest = json::from_value(artifact.manifest.clone())?;
    let mut pages = Vec::new();
    for (id, page) in &manifest.pages {
        let tree = releases::json_file(artifact, &page.ui.path)
            .await?
            .ok_or_else(|| RegistryError::conflict("A page of the revision is missing from its artifact."))?;
        pages.push(RevisionPage {
            id: id.clone(),
            page: page.clone(),
            tree,
        });
    }
    let mut panels = Vec::new();
    for (slot, file) in &manifest.ui {
        let tree = releases::json_file(artifact, &file.path)
            .await?
            .ok_or_else(|| RegistryError::conflict("A panel of the revision is missing from its artifact."))?;
        panels.push((slot.clone(), tree));
    }
    let storage_document = match &manifest.storage {
        Some(file) => releases::json_file(artifact, &file.path).await?,
        None => None,
    };
    let storage = installation_history::storage_of(artifact).await?;
    Ok(RevisionContents {
        manifest,
        pages,
        panels,
        storage,
        storage_document,
    })
}

impl RevisionContents {
    /// The record operations the pages and panels use, per collection that has an access class (the
    /// runtime ignores operations on others): reads for record sources, lists for queries,
    /// updates and creates for record forms, transitions for transition steps and board moves.
    pub fn required_operations(&self) -> laravel::Result<CollectionOperations> {
        let mut operations: BTreeMap<String, BTreeSet<RecordOperation>> = BTreeMap::new();
        let trees = self
            .pages
            .iter()
            .map(|page| &page.tree)
            .chain(self.panels.iter().map(|(_, tree)| tree));
        for tree in trees {
            for (collection, ops) in tree_operations(tree)? {
                operations.entry(collection).or_default().extend(ops);
            }
        }
        let with_access = |name: &String| {
            self.storage
                .as_ref()
                .and_then(|storage| storage.collections.get(name))
                .is_some_and(|collection| collection.access.is_some())
        };
        Ok(CollectionOperations(
            operations
                .into_iter()
                .filter(|(name, _)| with_access(name))
                .map(|(name, ops)| (name, Names::new(ops.iter().map(|op| op.name()))))
                .collect(),
        ))
    }

    /// The collections the revision declares.
    pub fn collections(&self) -> Names {
        Names::new(
            self.storage
                .iter()
                .flat_map(|storage| storage.collections.keys().cloned()),
        )
    }
}
