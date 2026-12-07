//! Resolving a replaceable region for a server-rendered page (ADR-0031, the TS SDK's
//! `region-resolve.ts`).
//!
//! The tenant's layout of a region is what one installed feature serves in the region's slot:
//! one signed `resolve-slot` call under the region's timeout, then exactly the page panel checks
//! (resources in the region's allowlist, the feature's records only through the region's access
//! classes). The host re-checks the layout itself (its blocks are the region's; nothing
//! writes). Anything but a clean replacement is the host's default: the region's blocks in
//! order. Never fails for tenant state or runtime failures.

use eachform_protocol::{UiNode, UiTree, placed_blocks};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::context::Resolved;
use crate::handler::resolve_slot;
use crate::panels::{Scope, resolve_panels};
use crate::server::Inner;

/// Why a region shows the host default.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RegionDefaultReason {
    /// No installed feature lays out the region for this tenant.
    NoReplacement,
    /// More than one does: neither applies.
    Conflict,
    /// The layout was withheld by the runtime or dropped by the host's checks.
    Withheld,
    /// The runtime could not answer in time.
    Unavailable,
    /// The context does not match the region's schema.
    BadContext,
    /// No signed-in user.
    SignedOut,
}

/// The result of [`crate::EachformServer::resolve_region`]: plain JSON, safe to pass to a client.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum RegionResolution {
    /// The region's blocks in the host's default order: render exactly these.
    Default {
        region: String,
        reason: RegionDefaultReason,
        blocks: Vec<String>,
        /// For `unavailable`: quote it to support.
        #[serde(rename = "diagnosticId", skip_serializing_if = "Option::is_none")]
        diagnostic_id: Option<String>,
    },
    /// The feature's layout, served like a slot panel; render only `blocks`, in this order.
    Replaced {
        region: String,
        feature: String,
        panel: Value,
        blocks: Vec<String>,
    },
}

fn nodes(node: &UiNode, out: &mut Vec<String>, blocks: &[String]) {
    match node {
        UiNode::HostBlock { block } if !blocks.contains(block) => {
            out.push(format!(
                "host block `{block}` is not one of the region's blocks"
            ));
        }
        UiNode::Form { id, .. } => {
            out.push(format!(
                "form `{id}`: a region layout shows and never writes"
            ));
        }
        UiNode::Button { id, .. } => {
            out.push(format!("button `{id}`: a region layout has no buttons"));
        }
        UiNode::Link { .. } => out.push("a region layout has no links".to_owned()),
        _ => {}
    }
    match node {
        UiNode::Stack { children, .. }
        | UiNode::Columns { children }
        | UiNode::Form { children, .. } => {
            children.iter().for_each(|child| nodes(child, out, blocks));
        }
        UiNode::When {
            then, otherwise, ..
        } => {
            nodes(then, out, blocks);
            if let Some(otherwise) = otherwise {
                nodes(otherwise, out, blocks);
            }
        }
        UiNode::List { item, .. } => nodes(item, out, blocks),
        _ => {}
    }
}

/// What the host refuses in a layout (the TS `regionTreeProblems`): blocks not the region's,
/// forms, buttons, links and board moves.
pub(crate) fn region_tree_problems(tree: &Value, blocks: &[String]) -> Vec<String> {
    let mut problems = Vec::new();
    match serde_json::from_value::<UiTree>(tree.clone()) {
        Ok(typed) => nodes(&typed.root, &mut problems, blocks),
        Err(error) => problems.push(format!("tree: {error}")),
    }
    if has_moves(&tree["root"]) {
        problems.push("a region layout's boards are read only".to_owned());
    }
    problems
}

fn has_moves(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(has_moves),
        Value::Object(members) => {
            (members.get("type").and_then(Value::as_str) == Some("board")
                && members.contains_key("moves"))
                || members.values().any(has_moves)
        }
        _ => false,
    }
}

pub(crate) async fn resolve_region<H: Sync>(
    inner: &Inner<H>,
    resolved: Option<&Resolved<H>>,
    name: &str,
    context: &Map<String, Value>,
) -> Result<RegionResolution, crate::error::ConfigError> {
    let slot = inner
        .registry
        .slot(name)
        .filter(|slot| slot.region.is_some())
        .ok_or_else(|| {
            crate::error::ConfigError::new(format!("region {name} is not registered"))
        })?;
    let Some(region) = &slot.region else {
        return Err(crate::error::ConfigError::new(format!(
            "region {name} is not registered"
        )));
    };
    let fallback =
        |reason: RegionDefaultReason, diagnostic_id: Option<String>| RegionResolution::Default {
            region: slot.name.clone(),
            reason,
            blocks: region.blocks.clone(),
            diagnostic_id,
        };
    let Some(resolved) = resolved else {
        return Ok(fallback(RegionDefaultReason::SignedOut, None));
    };
    if slot
        .context
        .check(&Value::Object(context.clone()))
        .is_some()
    {
        return Ok(fallback(RegionDefaultReason::BadContext, None));
    }
    if inner
        .index
        .as_ref()
        .is_some_and(|index| index.proves_no_panel(&resolved.context.tenant_id, &slot.name))
    {
        return Ok(fallback(RegionDefaultReason::NoReplacement, None));
    }
    let trace_id = inner.ids.trace_id();
    let resolution = match resolve_slot(
        inner,
        slot,
        &resolved.context,
        context,
        &trace_id,
        Some(region.timeout_ms),
    )
    .await
    {
        Ok(resolution) => resolution,
        Err(error) => {
            let diagnostic_id = inner.ids.diagnostic_id();
            tracing::warn!(trace_id, diagnostic_id, region = %slot.name, detail = %error.log, "eachform.region.unavailable");
            return Ok(fallback(
                RegionDefaultReason::Unavailable,
                Some(diagnostic_id),
            ));
        }
    };
    let panels = resolution["panels"].as_array().cloned().unwrap_or_default();
    let mut features: Vec<&str> = panels
        .iter()
        .filter_map(|p| p["feature"].as_str())
        .collect();
    features.sort_unstable();
    features.dedup();
    let Some(feature) = features.first().map(|f| (*f).to_owned()) else {
        return Ok(fallback(RegionDefaultReason::NoReplacement, None));
    };
    if features.len() > 1 || panels.len() > 1 {
        tracing::warn!(trace_id, region = %slot.name, features = %features.join(" "), "eachform.region.conflict");
        return Ok(fallback(RegionDefaultReason::Conflict, None));
    }
    let scope = Scope::region(inner, slot, region, resolved, &trace_id);
    let Some(panel) = resolve_panels(&scope, &panels).await.into_iter().next() else {
        tracing::info!(trace_id, region = %slot.name, feature, "eachform.region.withheld");
        return Ok(fallback(RegionDefaultReason::Withheld, None));
    };
    let problems = region_tree_problems(&panel["tree"], &region.blocks);
    if !problems.is_empty() {
        tracing::warn!(trace_id, region = %slot.name, feature, detail = %problems.join("; "), "eachform.region.refused");
        return Ok(fallback(RegionDefaultReason::Withheld, None));
    }
    let blocks = serde_json::from_value::<UiTree>(panel["tree"].clone())
        .map(|tree| {
            placed_blocks(&tree)
                .into_iter()
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    tracing::info!(trace_id, region = %slot.name, feature, "eachform.region.replaced");
    Ok(RegionResolution::Replaced {
        region: slot.name.clone(),
        feature,
        panel,
        blocks,
    })
}
