use laravel::config::Section;

/// Settings of the feature registry: blob storage, build leases and snapshot signing.
#[derive(Debug, Clone, Section)]
pub struct Registry {
    /// Filesystem disk that holds content-addressed blobs (`blobs/sha256/<hex>`).
    #[env("EACHFORM_BLOB_DISK", default = "s3")]
    pub blob_disk: String,

    /// How long a build-worker lease lasts without a heartbeat, in seconds.
    #[env("EACHFORM_BUILD_LEASE_SECONDS", default = 300)]
    pub build_lease_seconds: i64,

    /// Leases a build may lose before it is marked expired.
    #[env("EACHFORM_BUILD_MAX_ATTEMPTS", default = 3)]
    pub build_max_attempts: i64,

    /// How many of an environment's newest snapshot generations runtimes may still sync from.
    #[env("EACHFORM_RETAINED_GENERATIONS", default = 10)]
    pub retained_generations: i64,

    /// The online signing key (ADR-0010). Without it, the certificate and the trust root,
    /// approvals and snapshot publication fail closed while the rest of the app keeps working.
    #[env("EACHFORM_SIGNING_KEY_FILE")]
    pub signing_key_file: Option<String>,

    /// The online key's certificate, signed by an offline root.
    #[env("EACHFORM_SIGNING_CERT_FILE")]
    pub signing_cert_file: Option<String>,

    /// Show an invitation's link to the owner who made it (development without a mailer). Never
    /// a password: the invitee still sets their own. Off unless set, whatever `APP_ENV` is.
    #[env("EACHFORM_SHOW_INVITE_LINKS", default = false)]
    pub show_invite_links: bool,

    /// The root public keys runtimes trust (`trust-root`). The certificate must verify under
    /// it, so the control plane never signs what its runtimes would reject.
    #[env("EACHFORM_TRUST_ROOT_FILE")]
    pub trust_root_file: Option<String>,
}
