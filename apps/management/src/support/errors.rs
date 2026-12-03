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

/// Turns `None` into a 404 that does not say which part of the scope was missing.
pub trait OrNotFound<T> {
    fn or_not_found(self) -> laravel::Result<T>;
}

impl<T> OrNotFound<T> for Option<T> {
    fn or_not_found(self) -> laravel::Result<T> {
        self.ok_or_else(RegistryError::not_found)
    }
}
