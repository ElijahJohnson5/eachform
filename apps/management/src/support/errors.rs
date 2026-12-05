use laravel::errors::Status;

/// Expected outcomes of registry operations. Their messages reach API clients, so they never
/// carry secrets, payloads or another organization's identifiers.
#[derive(Debug, thiserror::Error, Status)]
pub enum RegistryError {
    #[error("Unauthenticated.")]
    #[status(401)]
    Unauthenticated,

    #[error("{0}")]
    #[status(403)]
    Forbidden(&'static str),

    #[error("Not Found")]
    #[status(404)]
    NotFound,

    /// A 404 that names the kind of resource missing (`app`, `environment`, …). Lookups are
    /// scoped to the caller's organization first, so it says nothing about other organizations:
    /// another organization's app is "no such app" as much as one that does not exist.
    #[error("Not Found")]
    #[status(404)]
    Missing(&'static str),

    #[error("{0}")]
    #[status(409)]
    Conflict(String),

    #[error("{0}")]
    #[status(413)]
    TooLarge(String),

    #[error("{0}")]
    #[status(422)]
    Invalid(String),

    #[error("{0}")]
    #[status(503)]
    Unavailable(&'static str),
}

impl RegistryError {
    pub fn invalid(message: impl Into<String>) -> laravel::Error {
        Self::Invalid(message.into()).into()
    }

    pub fn conflict(message: impl Into<String>) -> laravel::Error {
        Self::Conflict(message.into()).into()
    }

    pub fn not_found() -> laravel::Error {
        Self::NotFound.into()
    }
}

/// Turns `None` into a 404: [`or_not_found`](OrNotFound::or_not_found) without saying what is
/// missing, [`or_missing`](OrNotFound::or_missing) naming the kind of resource (API bodies
/// `{"error":"not_found","resource":…}`), for lookups already scoped to the caller.
pub trait OrNotFound<T> {
    fn or_not_found(self) -> laravel::Result<T>;
    fn or_missing(self, resource: &'static str) -> laravel::Result<T>;
}

impl<T> OrNotFound<T> for Option<T> {
    fn or_not_found(self) -> laravel::Result<T> {
        self.ok_or_else(RegistryError::not_found)
    }

    fn or_missing(self, resource: &'static str) -> laravel::Result<T> {
        self.ok_or_else(|| RegistryError::Missing(resource).into())
    }
}

/// The machine API's body for a 404: `{"message":"Not Found","error":"not_found"}`, with
/// `resource` when the error names one.
pub fn not_found_body(error: &RegistryError) -> Option<serde_json::Value> {
    match error {
        RegistryError::NotFound => Some(serde_json::json!({ "message": "Not Found", "error": "not_found" })),
        RegistryError::Missing(resource) => Some(serde_json::json!({
            "message": "Not Found",
            "error": "not_found",
            "resource": resource,
        })),
        _ => None,
    }
}

/// An expected refusal with a stable code that clients act on (Studio, publication requests):
/// `{"message", "code", "details"}` on the API.
#[derive(Debug, thiserror::Error, Status)]
#[error("{message}")]
#[status(409)]
pub struct Refusal {
    pub code: &'static str,
    pub message: String,
    pub details: serde_json::Value,
}

/// A conditional request whose precondition no longer holds (`If-Match` on an installation
/// change): `412` with the same `{"message", "code", "details"}` body as a [`Refusal`].
#[derive(Debug, thiserror::Error, Status)]
#[error("{message}")]
#[status(412)]
pub struct PreconditionFailed {
    pub code: &'static str,
    pub message: String,
    pub details: serde_json::Value,
}

impl Refusal {
    pub fn plain(code: &'static str, message: impl Into<String>) -> laravel::Error {
        Self::with(code, message, serde_json::Value::Null)
    }

    pub fn with(code: &'static str, message: impl Into<String>, details: serde_json::Value) -> laravel::Error {
        Self {
            code,
            message: message.into(),
            details,
        }
        .into()
    }
}
