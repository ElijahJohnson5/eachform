//! `eachform-keytool`: SLH-DSA keys, key certificates and trust roots for Phase 3 signing
//! (ADR-0010; `protocol/README.md`, Signatures).
//!
//! ```text
//! eachform-keytool gen-root   --key-id ID --out ROOT.key.json --public ROOT.pub.json
//! eachform-keytool gen-key    --key-id ID --out KEY.key.json --public KEY.pub.json
//! eachform-keytool certify    --root ROOT.key.json --key KEY.pub.json --purposes artifact,snapshot,index
//!                             [--not-before T] [--not-after T | --days N] --out KEY.cert.json
//! eachform-keytool trust-root --root ROOT.pub.json [--root ...] --out TRUST.json
//! eachform-keytool sign       --key KEY.key.json [--certificate KEY.cert.json] --type TYPE
//!                             --payload PAYLOAD.json --out ENVELOPE.json
//! eachform-keytool verify     --trust TRUST.json --type TYPE [--now T] ENVELOPE.json
//! ```
//!
//! `TYPE` is `artifact`, `snapshot`, `index` or `key-certificate` (`verify` also takes
//! `sync-response`: a whole runtime sync response, both envelopes); times are
//! `2026-12-03T10:00:00Z`. Private key files are written with mode 0600, never over an existing
//! file, and refused when group or others can read them. Nothing secret is ever printed.

use std::io::Write as _;
use std::path::Path;
use std::process::ExitCode;

use eachform_protocol::signature::{
    EnvelopeSigner, FileSigner, KeyCertificate, MAX_CERTIFICATE_LIFETIME_DAYS,
    MAX_CERTIFICATE_LIFETIME_SECONDS, PayloadType, PublicKeyFile, Purpose, RootKey, SignatureAlg,
    SignedEnvelope, Signer, TrustRoot, Verified, certify, sign_value, verify_envelope,
    verify_sync_response,
};
use eachform_protocol::utc::{format_utc_seconds, now_unix_seconds, parse_utc_seconds};
use eachform_protocol::{
    ArtifactDescriptor, Document, InstallationIndex, InstallationSnapshot, WireDocument, decode,
    parse_document,
};
use serde::Serialize;

/// Validity of a certificate when neither `--days` nor `--not-after` is given.
const DEFAULT_CERTIFICATE_DAYS: i64 = 90;

const USAGE: &str =
    "usage: eachform-keytool <gen-root|gen-key|certify|trust-root|sign|verify> [options]
  gen-root   --key-id ID --out ROOT.key.json --public ROOT.pub.json
  gen-key    --key-id ID --out KEY.key.json --public KEY.pub.json
  certify    --root ROOT.key.json --key KEY.pub.json --purposes artifact,snapshot,index
             [--not-before T] [--not-after T | --days N] --out KEY.cert.json
  trust-root --root ROOT.pub.json [--root ...] --out TRUST.json
  sign       --key KEY.key.json [--certificate KEY.cert.json] --type TYPE --payload FILE --out FILE
  verify     --trust TRUST.json --type TYPE [--now T] ENVELOPE.json
TYPE: artifact, snapshot, index or key-certificate; verify also takes sync-response. Times: 2026-12-03T10:00:00Z.
Certificates last 90 days by default and at most 400 (ADR-0010).";

/// A failure: what to print and the exit code.
struct Failure {
    message: String,
    code: u8,
}

impl Failure {
    fn usage(message: impl Into<String>) -> Self {
        Self {
            message: format!("{}\n{USAGE}", message.into()),
            code: 2,
        }
    }

    fn error(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: 1,
        }
    }
}

type Outcome = Result<String, Failure>;

/// Parsed `--name value` options and positional arguments.
struct Args {
    options: Vec<(String, String)>,
    positional: Vec<String>,
}

impl Args {
    fn parse(args: &[String]) -> Result<Self, Failure> {
        let mut options = Vec::new();
        let mut positional = Vec::new();
        let mut iter = args.iter();
        while let Some(arg) = iter.next() {
            if let Some(name) = arg.strip_prefix("--") {
                let value = iter
                    .next()
                    .ok_or_else(|| Failure::usage(format!("--{name} needs a value")))?;
                options.push((name.to_owned(), value.clone()));
            } else {
                positional.push(arg.clone());
            }
        }
        Ok(Self {
            options,
            positional,
        })
    }

    fn check(&self, allowed: &[&str], positional: usize) -> Result<(), Failure> {
        if let Some((name, _)) = self
            .options
            .iter()
            .find(|(name, _)| !allowed.contains(&name.as_str()))
        {
            return Err(Failure::usage(format!("unknown option --{name}")));
        }
        if self.positional.len() != positional {
            return Err(Failure::usage("unexpected arguments"));
        }
        for name in allowed {
            if self
                .options
                .iter()
                .filter(|(option, _)| option == name)
                .count()
                > 1
                && *name != "root"
            {
                return Err(Failure::usage(format!("--{name} given twice")));
            }
        }
        Ok(())
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.options
            .iter()
            .find(|(option, _)| option == name)
            .map(|(_, value)| value.as_str())
    }

    fn required(&self, name: &str) -> Result<&str, Failure> {
        self.get(name)
            .ok_or_else(|| Failure::usage(format!("--{name} is required")))
    }

    fn all(&self, name: &str) -> Vec<&str> {
        self.options
            .iter()
            .filter(|(option, _)| option == name)
            .map(|(_, value)| value.as_str())
            .collect()
    }
}

fn read_document<T: WireDocument>(path: &str) -> Result<T, Failure> {
    let bytes = std::fs::read(path).map_err(|err| Failure::error(format!("{path}: {err}")))?;
    decode(&bytes).map_err(|err| Failure::error(format!("{path}: {err}")))
}

fn read_signer(path: &str) -> Result<FileSigner, Failure> {
    FileSigner::read(Path::new(path)).map_err(|err| Failure::error(format!("{path}: {err}")))
}

/// Writes a public document (pretty JSON); never overwrites.
fn write_public<T: Serialize>(path: &str, value: &T) -> Result<(), Failure> {
    let mut text = serde_json::to_string_pretty(value)
        .map_err(|err| Failure::error(format!("{path}: {err}")))?;
    text.push('\n');
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|err| Failure::error(format!("{path}: {err}")))?;
    file.write_all(text.as_bytes())
        .map_err(|err| Failure::error(format!("{path}: {err}")))
}

fn generate(args: &Args, role: &str) -> Outcome {
    args.check(&["key-id", "out", "public"], 0)?;
    let key_id = args.required("key-id")?;
    let (out, public) = (args.required("out")?, args.required("public")?);
    let probe = PublicKeyFile {
        protocol: 1,
        key_id: key_id.to_owned(),
        alg: SignatureAlg::SlhDsaSha2_128s,
        public_key: "A".repeat(43),
    };
    // Validate the key id before generating anything.
    eachform_protocol::validate_value(
        Document::PublicKey,
        &serde_json::to_value(&probe).map_err(|err| Failure::error(err.to_string()))?,
    )
    .map_err(|_| {
        Failure::usage(format!(
            "invalid key id `{key_id}`: lower-case letters, digits and hyphens, at most 64"
        ))
    })?;
    if Path::new(public).exists() {
        return Err(Failure::error(format!("{public}: already exists")));
    }
    let signer = FileSigner::generate(key_id).map_err(|err| Failure::error(err.to_string()))?;
    signer
        .write(Path::new(out))
        .map_err(|err| Failure::error(format!("{out}: {err}")))?;
    write_public(public, &signer.public_key_file())?;
    Ok(format!(
        "generated {role} key {key_id}: private key {out} (mode 0600), public key {public}"
    ))
}

fn parse_time(name: &str, text: &str) -> Result<i64, Failure> {
    parse_utc_seconds(text).ok_or_else(|| {
        Failure::usage(format!(
            "--{name}: `{text}` is not like 2026-12-03T10:00:00Z"
        ))
    })
}

fn time_text(seconds: i64) -> Result<String, Failure> {
    format_utc_seconds(seconds).ok_or_else(|| Failure::error("time out of range"))
}

fn parse_purposes(text: &str) -> Result<Vec<Purpose>, Failure> {
    let mut purposes = Vec::new();
    for name in text.split(',') {
        let purpose = match name {
            "artifact" => Purpose::Artifact,
            "snapshot" => Purpose::Snapshot,
            "index" => Purpose::Index,
            other => return Err(Failure::usage(format!("unknown purpose `{other}`"))),
        };
        if purposes.contains(&purpose) {
            return Err(Failure::usage(format!("purpose `{name}` given twice")));
        }
        purposes.push(purpose);
    }
    Ok(purposes)
}

fn certify_key(args: &Args) -> Outcome {
    args.check(
        &[
            "root",
            "key",
            "purposes",
            "not-before",
            "not-after",
            "days",
            "out",
        ],
        0,
    )?;
    let root = read_signer(args.required("root")?)?;
    let key: PublicKeyFile = read_document(args.required("key")?)?;
    let purposes = parse_purposes(args.required("purposes")?)?;
    let not_before = match args.get("not-before") {
        Some(text) => parse_time("not-before", text)?,
        None => now_unix_seconds(),
    };
    let not_after = match (args.get("not-after"), args.get("days")) {
        (Some(text), None) => parse_time("not-after", text)?,
        (None, Some(days)) => {
            let days: i64 = days
                .parse()
                .ok()
                .filter(|days| (1..=MAX_CERTIFICATE_LIFETIME_DAYS).contains(days))
                .ok_or_else(|| {
                    Failure::usage(format!("--days: 1 to {MAX_CERTIFICATE_LIFETIME_DAYS}"))
                })?;
            not_before + days * 86_400
        }
        (None, None) => not_before + DEFAULT_CERTIFICATE_DAYS * 86_400,
        _ => return Err(Failure::usage("give at most one of --not-after and --days")),
    };
    if not_after - not_before > MAX_CERTIFICATE_LIFETIME_SECONDS {
        return Err(Failure::usage(format!(
            "a certificate may be valid for at most {MAX_CERTIFICATE_LIFETIME_DAYS} days (ADR-0010)"
        )));
    }
    let certificate = KeyCertificate {
        protocol: 1,
        key_id: key.key_id.clone(),
        alg: key.alg,
        public_key: key.public_key,
        purposes,
        not_before: time_text(not_before)?,
        not_after: time_text(not_after)?,
        issuer: root.key_id().to_owned(),
    };
    let envelope = certify(&certificate, &root).map_err(|err| Failure::error(err.to_string()))?;
    let out = args.required("out")?;
    write_public(out, &envelope)?;
    Ok(format!(
        "certified {} by {} for {} from {} until {}: {out}",
        certificate.key_id,
        certificate.issuer,
        args.required("purposes")?,
        certificate.not_before,
        certificate.not_after
    ))
}

fn trust_root(args: &Args) -> Outcome {
    args.check(&["root", "out"], 0)?;
    let paths = args.all("root");
    if paths.is_empty() {
        return Err(Failure::usage("--root is required"));
    }
    let mut roots: Vec<RootKey> = Vec::new();
    for path in paths {
        let bytes = std::fs::read(path).map_err(|err| Failure::error(format!("{path}: {err}")))?;
        // A public key file; private key files are refused so they are never read by accident.
        let key: PublicKeyFile = decode(&bytes).map_err(|_| {
            Failure::error(format!(
                "{path}: not a public key file (use the --public output of gen-root)"
            ))
        })?;
        roots.push(key.root_key());
    }
    let trust = TrustRoot { protocol: 1, roots };
    eachform_protocol::validate_value(
        Document::TrustRoot,
        &serde_json::to_value(&trust).map_err(|err| Failure::error(err.to_string()))?,
    )
    .map_err(|err| Failure::error(format!("trust root: {err}")))?;
    let out = args.required("out")?;
    write_public(out, &trust)?;
    let ids: Vec<&str> = trust
        .roots
        .iter()
        .map(|root| root.key_id.as_str())
        .collect();
    Ok(format!("trust root with {}: {out}", ids.join(", ")))
}

fn payload_type(text: &str) -> Result<PayloadType, Failure> {
    match text {
        "artifact" => Ok(PayloadType::Artifact),
        "snapshot" => Ok(PayloadType::InstallationSnapshot),
        "index" => Ok(PayloadType::InstallationIndex),
        "key-certificate" => Ok(PayloadType::KeyCertificate),
        other => Err(Failure::usage(format!("unknown type `{other}`"))),
    }
}

fn sign(args: &Args) -> Outcome {
    args.check(&["key", "certificate", "type", "payload", "out"], 0)?;
    let kind = payload_type(args.required("type")?)?;
    let path = args.required("payload")?;
    let bytes = std::fs::read(path).map_err(|err| Failure::error(format!("{path}: {err}")))?;
    let payload = parse_document(kind.document(), &bytes)
        .map_err(|err| Failure::error(format!("{path}: {err}")))?;
    let signer = read_signer(args.required("key")?)?;
    let envelope: SignedEnvelope = match args.get("certificate") {
        Some(certificate) => {
            let certificate: SignedEnvelope = read_document(certificate)?;
            EnvelopeSigner::new(Box::new(signer), certificate)
                .and_then(|signer| signer.sign_value(kind, &payload))
        }
        None => sign_value(kind, &payload, &signer, None),
    }
    .map_err(|err| Failure::error(err.to_string()))?;
    let out = args.required("out")?;
    write_public(out, &envelope)?;
    let digest = envelope
        .object_digest()
        .map_err(|err| Failure::error(err.to_string()))?;
    Ok(format!("signed {} {digest}: {out}", kind.as_str()))
}

fn summary<T>(verified: &Verified<T>, kind: PayloadType) -> String {
    format!(
        "valid {}\nobject digest {}\nenvelope digest {}\nsigned by {} (root {})",
        kind.as_str(),
        verified.object_digest,
        verified.envelope_digest,
        verified.key_id,
        verified.root_key_id
    )
}

fn verify(args: &Args) -> Outcome {
    args.check(&["trust", "type", "now"], 1)?;
    let trust: TrustRoot = read_document(args.required("trust")?)?;
    let kind = args.required("type")?;
    let now = match args.get("now") {
        Some(text) => parse_time("now", text)?,
        None => now_unix_seconds(),
    };
    let path = &args.positional[0];
    let bytes = std::fs::read(path).map_err(|err| Failure::error(format!("{path}: {err}")))?;
    if kind == "sync-response" {
        // A whole `GET /api/v1/runtime/snapshots/latest` body: both envelopes, and the index
        // bound to the snapshot (semantic stage).
        return verify_sync_response(&bytes, &trust, now)
            .map(|(snapshot, index)| {
                format!(
                    "{}\n{}",
                    summary(&snapshot, PayloadType::InstallationSnapshot),
                    summary(&index, PayloadType::InstallationIndex)
                )
            })
            .map_err(|err| Failure::error(format!("invalid: {err}")));
    }
    let kind = payload_type(kind)?;
    let result = match kind {
        PayloadType::Artifact => {
            verify_envelope::<ArtifactDescriptor>(&bytes, &trust, now).map(|v| summary(&v, kind))
        }
        PayloadType::InstallationSnapshot => {
            verify_envelope::<InstallationSnapshot>(&bytes, &trust, now).map(|v| summary(&v, kind))
        }
        PayloadType::InstallationIndex => {
            verify_envelope::<InstallationIndex>(&bytes, &trust, now).map(|v| summary(&v, kind))
        }
        PayloadType::KeyCertificate => {
            verify_envelope::<KeyCertificate>(&bytes, &trust, now).map(|v| summary(&v, kind))
        }
    };
    result.map_err(|err| Failure::error(format!("invalid: {err}")))
}

fn run(args: &[String]) -> Outcome {
    let Some((command, rest)) = args.split_first() else {
        return Err(Failure::usage("no command"));
    };
    let parsed = Args::parse(rest)?;
    match command.as_str() {
        "gen-root" => generate(&parsed, "root"),
        "gen-key" => generate(&parsed, "online"),
        "certify" => certify_key(&parsed),
        "trust-root" => trust_root(&parsed),
        "sign" => sign(&parsed),
        "verify" => verify(&parsed),
        "help" | "--help" | "-h" => Ok(USAGE.to_owned()),
        other => Err(Failure::usage(format!("unknown command `{other}`"))),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(message) => {
            let _ = writeln!(std::io::stdout(), "{message}");
            ExitCode::SUCCESS
        }
        Err(failure) => {
            let _ = writeln!(std::io::stderr(), "eachform-keytool: {}", failure.message);
            ExitCode::from(failure.code)
        }
    }
}
