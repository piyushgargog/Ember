use ember_vault::VaultError;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug)]
pub enum Error {
    /// The vault is locked, or was locked while the work was running.
    Locked,
    /// The record was edited since the caller read it.
    Changed,
    /// The sync place or backup holds another vault.
    OtherVault,
    Crypto(VaultError),
    Storage(String),
    Network(String),
    Server {
        status: u16,
        message: String,
    },
    Invalid(String),
}

impl Error {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::Invalid(message.into())
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Locked => f.write_str("Ember is locked"),
            Self::Changed => f.write_str("This record was changed since. Check it again."),
            Self::OtherVault => {
                f.write_str("This belongs to a different Ember vault. Nothing was changed.")
            }
            Self::Crypto(error) => error.fmt(f),
            Self::Storage(message) => write!(f, "Storage error: {message}"),
            Self::Network(message) => write!(f, "Network error: {message}"),
            Self::Server { message, .. } => f.write_str(message),
            Self::Invalid(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for Error {}

impl From<VaultError> for Error {
    fn from(error: VaultError) -> Self {
        Self::Crypto(error)
    }
}
