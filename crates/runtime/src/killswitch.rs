//! The host-local kill switch (`adaptive.policy.json`, protocol `kill-switch-policy`, ADR-0008).
//!
//! The host operator writes the file; the runtime reads it without the control plane, in local
//! and managed mode alike, so it works fully offline.
//!
//! - **`deny`** (feature, optional tenant and hook): a guard evaluation for a tenant that has the
//!   feature installed, on a matching hook, is `denied` with reason code `kill_switch` (and the
//!   entry's `reason` as message). No guard runs. Always allowed: it is the safe direction.
//! - **`disable`** (feature, optional tenant, `reason`, `overrideRequired`): the feature's panels
//!   are withheld and its guards removed for matching tenants. Every guard is required
//!   (ADR-0006), so an entry for a feature that has guards takes effect only with
//!   `overrideRequired: true`; otherwise it is ignored and reported ([`KillSwitch::issues`]).
//!   An effective disable that removes guards is logged as a privileged action.
//! - **Reading:** at start and on every poll; a new digest of the bytes is a change (size and
//!   modification time are not trusted: timestamp-preserving copies hide an edit). A
//!   file that is missing or invalid at start denies everything ([`KillSwitch::deny_all`]); one
//!   that becomes invalid later keeps the previous policy and reports the error.
//!
//! "Deny everything" denies every guard evaluation (one `kill_switch` reason per feature the
//! tenant has installed; a tenant with none gets `unavailable` with kind `kill_switch`, because
//! a denial reason must name a feature) and withholds every panel.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use adaptive_protocol::{
    DenialReason, Document, KillSwitchPolicy, KillSwitchStatus, decode, digest_bytes, digest_json,
};
use tracing::{error, info, warn};

use crate::installations::{Installation, Installations};

/// Reason code of a kill-switch denial.
pub const KILL_SWITCH_REASON: &str = "kill_switch";
/// Most reasons in one denial (the `evaluation-outcome` schema's `maxItems`).
const MAX_REASONS: usize = 32;

/// A policy in force.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KillSwitch {
    policy: KillSwitchPolicy,
    deny_all: bool,
    status: Option<KillSwitchStatus>,
}

impl Default for KillSwitch {
    fn default() -> Self {
        Self::none()
    }
}

impl KillSwitch {
    /// No policy: nothing denied or disabled.
    #[must_use]
    pub const fn none() -> Self {
        Self {
            policy: KillSwitchPolicy {
                protocol: 1,
                deny: None,
                disable: None,
            },
            deny_all: false,
            status: None,
        }
    }

    /// Everything denied: the policy file was missing or invalid at start.
    #[must_use]
    pub fn deny_all() -> Self {
        Self {
            deny_all: true,
            ..Self::none()
        }
    }

    /// Parses a policy file's bytes (all protocol stages).
    ///
    /// # Errors
    ///
    /// The protocol error, as text.
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let policy: KillSwitchPolicy = decode(bytes).map_err(|e| e.to_string())?;
        let digest = digest_json(&policy).map_err(|e| e.to_string())?;
        let entries =
            policy.deny.as_ref().map_or(0, Vec::len) + policy.disable.as_ref().map_or(0, Vec::len);
        Ok(Self {
            policy,
            deny_all: false,
            status: Some(KillSwitchStatus {
                digest: digest.as_str().to_owned(),
                entries: entries as u64,
            }),
        })
    }

    /// Whether everything is denied.
    #[must_use]
    pub const fn denies_everything(&self) -> bool {
        self.deny_all
    }

    /// The `killSwitch` member of an ack (`None` without a valid policy).
    #[must_use]
    pub fn status(&self) -> Option<&KillSwitchStatus> {
        self.status.as_ref()
    }

    /// The denial reasons for `tenant` on `hook`, given its installations: one per installed
    /// feature a `deny` entry matches (every installed feature when everything is denied).
    /// Empty when nothing is denied, and also when everything is denied but the tenant has no
    /// feature installed (the caller fails closed separately).
    #[must_use]
    pub fn deny_reasons(
        &self,
        tenant: &str,
        hook: &str,
        installs: &[Installation],
    ) -> Vec<DenialReason> {
        let mut reasons = Vec::new();
        for install in installs {
            let feature = install.feature_id();
            let entry = self.policy.deny.iter().flatten().find(|entry| {
                entry.feature == feature
                    && entry.tenant.as_deref().is_none_or(|t| t == tenant)
                    && entry.hook.as_deref().is_none_or(|h| h == hook)
            });
            if self.deny_all || entry.is_some() {
                reasons.push(DenialReason {
                    feature: feature.to_owned(),
                    reason_code: Some(KILL_SWITCH_REASON.to_owned()),
                    message: entry.and_then(|entry| entry.reason.clone()),
                });
            }
        }
        reasons.truncate(MAX_REASONS);
        reasons
    }

    /// Whether `install` is disabled for `tenant`: a `disable` entry matches, and either the
    /// feature has no guards or the entry confirms `overrideRequired`.
    #[must_use]
    pub fn disables(&self, tenant: &str, install: &Installation) -> bool {
        self.policy.disable.iter().flatten().any(|entry| {
            entry.feature == install.feature_id()
                && entry.tenant.as_deref().is_none_or(|t| t == tenant)
                && (install.manifest().logic.is_empty() || entry.override_required == Some(true))
        })
    }

    /// `disable` entries that cannot take effect on `installations`: they name an installed
    /// feature with guards without `overrideRequired: true`. Also logs every effective disable
    /// that removes guards as a privileged action.
    #[must_use]
    pub fn issues(&self, installations: Option<&Installations>) -> Vec<String> {
        let mut issues = Vec::new();
        let Some(installations) = installations else {
            return issues;
        };
        for entry in self.policy.disable.iter().flatten() {
            let guarded = installations.has_guarded_feature(&entry.feature);
            if !guarded {
                continue;
            }
            if entry.override_required == Some(true) {
                warn!(
                    privileged = true,
                    feature = %entry.feature,
                    tenant = entry.tenant.as_deref().unwrap_or("*"),
                    reason = %entry.reason,
                    "kill switch disables a feature with required guards (overrideRequired)"
                );
            } else {
                issues.push(format!(
                    "disable entry for `{}` ignored: the feature has guards and the entry lacks overrideRequired: true",
                    entry.feature
                ));
            }
        }
        issues
    }
}

/// What the runtime knows about its policy file.
#[derive(Debug)]
pub struct KillSwitchFile {
    path: PathBuf,
    fingerprint: Option<Fingerprint>,
    current: Arc<KillSwitch>,
    error: Option<String>,
}

/// The digest of the policy bytes in force. Size and modification time are not used: copies
/// that preserve timestamps (`cp -p`, `rsync -t`, `tar x`) and coarse-mtime file systems would
/// hide a same-length edit (P3X-8).
#[derive(Debug, Clone, PartialEq, Eq)]
struct Fingerprint {
    digest: String,
}

impl KillSwitchFile {
    /// Reads `path` at start: a missing or invalid file denies everything.
    #[must_use]
    pub fn open(path: &Path) -> Self {
        let mut file = Self {
            path: path.to_path_buf(),
            fingerprint: None,
            current: Arc::new(KillSwitch::deny_all()),
            error: None,
        };
        match read_policy(path) {
            Ok((policy, fingerprint)) => {
                info!(path = %path.display(), entries = policy.status().map_or(0, |s| s.entries), "kill switch loaded");
                file.current = Arc::new(policy);
                file.fingerprint = Some(fingerprint);
            }
            Err(message) => {
                error!(path = %path.display(), %message, "kill switch invalid at start: every guard is denied and every panel withheld");
                file.error = Some(format!(
                    "the policy file is invalid at start, so everything is denied: {message}"
                ));
            }
        }
        file
    }

    /// Reads the file and compares its digest with the policy in force, on every poll (the file
    /// is a few KiB at most). `true` when something an ack reports changed: a new policy is in
    /// force, the file turned invalid (the previous policy stays, the error is recorded) or a
    /// recorded error cleared.
    pub fn poll(&mut self) -> bool {
        let bytes = match read_bytes(&self.path) {
            Ok(bytes) => bytes,
            Err(message) => return self.fail(message),
        };
        let digest = digest_bytes(&bytes);
        if self
            .fingerprint
            .as_ref()
            .is_some_and(|known| known.digest == digest.as_str())
        {
            return false;
        }
        match parse_policy(&bytes) {
            Ok((policy, fingerprint)) => {
                let same = self
                    .fingerprint
                    .as_ref()
                    .is_some_and(|known| known.digest == fingerprint.digest);
                self.fingerprint = Some(fingerprint);
                let error_cleared = self.error.take().is_some();
                if same && !self.current.denies_everything() {
                    return error_cleared;
                }
                info!(path = %self.path.display(), entries = policy.status().map_or(0, |s| s.entries), "kill switch changed");
                self.current = Arc::new(policy);
                true
            }
            Err(message) => self.fail(message),
        }
    }

    /// Records an invalid file; `true` when the error is new (an ack should report it).
    fn fail(&mut self, message: String) -> bool {
        let new = self.error.as_deref() != Some(message.as_str());
        if new {
            error!(path = %self.path.display(), %message, "kill switch file invalid; the previous policy stays in force");
        }
        // Forget the fingerprint so a later valid write is read even if it restores the old
        // size and time.
        self.fingerprint = None;
        self.error = Some(message);
        new
    }

    /// The policy in force.
    #[must_use]
    pub fn current(&self) -> Arc<KillSwitch> {
        Arc::clone(&self.current)
    }

    /// The last read error, if the file is invalid now.
    #[must_use]
    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }
}

/// Reads the policy file: a regular file within the protocol's byte limit.
fn read_bytes(path: &Path) -> Result<Vec<u8>, String> {
    let max = Document::KillSwitchPolicy.limits().max_bytes as u64;
    let file = File::open(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "the policy file is missing".to_owned(),
        kind => kind.to_string(),
    })?;
    let metadata = file.metadata().map_err(|e| e.kind().to_string())?;
    if !metadata.is_file() {
        return Err("not a regular file".into());
    }
    let mut bytes = Vec::new();
    file.take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.kind().to_string())?;
    if bytes.len() as u64 > max {
        return Err(format!("larger than {max} bytes"));
    }
    Ok(bytes)
}

fn parse_policy(bytes: &[u8]) -> Result<(KillSwitch, Fingerprint), String> {
    let policy = KillSwitch::parse(bytes)?;
    Ok((
        policy,
        Fingerprint {
            digest: digest_bytes(bytes).as_str().to_owned(),
        },
    ))
}

/// Reads and parses the policy file.
fn read_policy(path: &Path) -> Result<(KillSwitch, Fingerprint), String> {
    parse_policy(&read_bytes(path)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_summarizes_a_policy() {
        let policy = KillSwitch::parse(
            br#"{"protocol":1,"deny":[{"feature":"f","hook":"job.beforeComplete"}],"disable":[{"feature":"g","reason":"r"}]}"#,
        )
        .unwrap();
        assert!(!policy.denies_everything());
        assert_eq!(policy.status().unwrap().entries, 2);
        assert!(KillSwitch::parse(br#"{"protocol":1,"deny":[{}]}"#).is_err());
        assert!(KillSwitch::deny_all().denies_everything());
        assert!(KillSwitch::none().status().is_none());
    }

    #[test]
    fn a_missing_file_at_start_denies_everything_and_later_errors_keep_the_policy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("adaptive.policy.json");
        let file = KillSwitchFile::open(&path);
        assert!(file.current().denies_everything());
        assert!(file.error().is_some());

        std::fs::write(&path, br#"{"protocol":1}"#).unwrap();
        let mut file = KillSwitchFile::open(&path);
        assert!(!file.current().denies_everything());
        assert!(!file.poll(), "unchanged");
        std::fs::write(&path, b"{not json").unwrap();
        assert!(file.poll(), "a new error is reported");
        assert!(!file.poll(), "the same error is reported once");
        assert!(file.error().is_some());
        assert!(!file.current().denies_everything(), "previous policy kept");
        std::fs::write(&path, br#"{"protocol":1}"#).unwrap();
        assert!(file.poll(), "the error cleared, same policy");
        assert!(file.error().is_none());
        assert!(!file.poll(), "unchanged again");
        std::fs::write(&path, br#"{"protocol":1,"deny":[{"feature":"f"}]}"#).unwrap();
        assert!(file.poll());
        assert!(file.error().is_none());
        assert_eq!(file.current().status().unwrap().entries, 1);
    }
}
