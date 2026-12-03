use laravel::config::Section;

/// Settings of the feature registry: blob storage, build leases and snapshot signing.
#[derive(Debug, Clone, Section)]
pub struct Registry {
    /// Filesystem disk that holds content-addressed blobs (`blobs/sha256/<hex>`).
    #[env("ADAPTIVE_BLOB_DISK", default = "s3")]
    pub blob_disk: String,

    /// How long a build-worker lease lasts without a heartbeat, in seconds.
    #[env("ADAPTIVE_BUILD_LEASE_SECONDS", default = 300)]
    pub build_lease_seconds: i64,

    /// Leases a build may lose before it is marked expired.
    #[env("ADAPTIVE_BUILD_MAX_ATTEMPTS", default = 3)]
    pub build_max_attempts: i64,

    /// How many of an environment's newest snapshot generations runtimes may still sync from.
    #[env("ADAPTIVE_RETAINED_GENERATIONS", default = 10)]
    pub retained_generations: i64,

    /// The online signing key (ADR-0010). Without it and the certificate, approvals and
    /// snapshot publication fail closed while the rest of the app keeps working.
    #[env("ADAPTIVE_SIGNING_KEY_FILE")]
    pub signing_key_file: Option<String>,

    /// The online key's certificate, signed by an offline root.
    #[env("ADAPTIVE_SIGNING_CERT_FILE")]
    pub signing_cert_file: Option<String>,
}
