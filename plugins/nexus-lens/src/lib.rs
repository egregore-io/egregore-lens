//! Storage for the local Electron host. Only the host knows the meaning of a row.
pub mod database;
pub mod lifecycle;
pub mod live_stream;
pub mod live_wal;
pub mod messages;
pub mod nexus_ipc;
mod pieces;
pub mod plugin_registry;
mod query;
mod schema;
pub mod socket_server;
pub mod sql_passthrough;
pub mod windows_pipe;
pub mod worker;

#[derive(Debug)]
pub enum Error {
    Refused(&'static str, String),
    Unavailable(String),
}
impl Error {
    pub fn invalid(msg: impl Into<String>) -> Self {
        Self::Refused("invalid_params", msg.into())
    }
    pub fn conflict(msg: impl Into<String>) -> Self {
        Self::Refused("precondition_failed", msg.into())
    }
}
impl From<rusqlite::Error> for Error {
    fn from(err: rusqlite::Error) -> Self {
        use rusqlite::ErrorCode::*;
        match err.sqlite_error_code() {
            Some(DiskFull) => {
                Self::Refused("disk_full", "There is no space left on the disk.".into())
            }
            Some(DatabaseBusy | DatabaseLocked) => Self::Refused(
                "storage_busy",
                "The database is busy. Try again shortly.".into(),
            ),
            Some(ReadOnly) => Self::Refused("read_only", "The database is read-only.".into()),
            Some(SystemIoFailure) => Self::Refused(
                "storage_io",
                "The disk could not complete the storage request.".into(),
            ),
            Some(rusqlite::ErrorCode::ConstraintViolation) => {
                Self::Refused("constraint_violation", "constraint violation".into())
            }
            Some(rusqlite::ErrorCode::Unknown) => {
                Self::invalid("invalid table, column or statement")
            }
            _ => Self::Unavailable("storage unavailable".into()),
        }
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(_, msg) | Self::Unavailable(msg) => f.write_str(msg),
        }
    }
}
impl std::error::Error for Error {}
pub type Result<T> = std::result::Result<T, Error>;

// Nexus bounds an entire worker reply to one MiB. Leave space for RPC metadata.
const PAGE_BYTES: usize = 1024 * 1024 - 16384;
