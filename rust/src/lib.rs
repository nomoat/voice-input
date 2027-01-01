#![forbid(unsafe_code)]
#![doc = include_str!("../README.md")]

mod audio;
mod pipeline;
mod plan;

pub mod evaluation;
pub use audio::*;
pub use pipeline::*;
pub use plan::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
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

#[cfg(test)]
mod tests;
