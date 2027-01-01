#![forbid(unsafe_code)]
#![doc = include_str!("../README.md")]

mod audio;
mod pipeline;
mod plan;

pub mod evaluation;
pub mod live;
pub use audio::*;
pub use pipeline::*;
pub use plan::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Unavailable(Unavailable),
    InvalidConfig,
    InvalidRange,
    Position { expected: u64 },
    TooLarge,
    Backpressure,
    Closed,
    NotPermitted,
    WrongProvider,
    MismatchedInput,
    Stale,
    InvalidResult,
    Unresolved,
    OutOfOrder,
    BudgetExceeded,
}

impl Error {
    /// Stable nonzero codes shared by native bindings. Zero always means success.
    pub fn code(self) -> i32 {
        match self {
            Self::Unavailable(reason) => reason as i32,
            Self::InvalidConfig => 101,
            Self::InvalidRange => 102,
            Self::Position { .. } => 103,
            Self::TooLarge => 104,
            Self::Backpressure => 105,
            Self::Closed => 106,
            Self::NotPermitted => 107,
            Self::WrongProvider => 108,
            Self::MismatchedInput => 109,
            Self::Stale => 110,
            Self::InvalidResult => 111,
            Self::Unresolved => 112,
            Self::OutOfOrder => 113,
            Self::BudgetExceeded => 114,
        }
    }
}

#[cfg(test)]
mod tests;
