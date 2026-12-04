use std::collections::BTreeMap;

use laravel::db;
use serde::{Deserialize, Serialize};

/// A sorted, de-duplicated list of names stored as a JSON array (scopes, grants, collections).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, db::Json)]
#[serde(transparent)]
pub struct Names(pub Vec<String>);

impl Names {
    pub fn new<I, S>(names: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut names: Vec<String> = names.into_iter().map(Into::into).collect();
        names.sort();
        names.dedup();
        Self(names)
    }

    pub fn contains(&self, name: &str) -> bool {
        self.0.iter().any(|candidate| candidate == name)
    }

    pub fn is_subset_of(&self, other: &Self) -> bool {
        self.0.iter().all(|name| other.contains(name))
    }

    pub fn as_slice(&self) -> &[String] {
        &self.0
    }
}

/// Record operations granted per collection (ADR-0016, ADR-0017), stored as a JSON object of
/// sorted, de-duplicated operation names. A collection without a key, or an empty object, grants
/// no operations.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, db::Json)]
#[serde(transparent)]
pub struct CollectionOperations(pub BTreeMap<String, Names>);

impl CollectionOperations {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Only the collections in `collections`.
    pub fn within(&self, collections: &Names) -> Self {
        Self(
            self.0
                .iter()
                .filter(|(collection, _)| collections.contains(collection))
                .map(|(collection, operations)| (collection.clone(), operations.clone()))
                .collect(),
        )
    }
}
