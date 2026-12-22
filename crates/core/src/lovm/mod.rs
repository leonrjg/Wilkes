//! LOVM: look-over-my-shoulder editor assistance. Reads a draft the way a
//! first-time reader would and reports what happened to that reader.
//!
//! Signals become events, events become verdicts and reader state, and those
//! are what the editor shows. See `docs/lovm.md`.

pub mod decisions;
pub mod events;
pub mod fitting;
pub mod planters;
pub mod reference;
pub mod segment;
pub mod session;
pub mod signals;
pub mod statistics;
pub mod types;
pub mod validation;
pub mod verdicts;
pub mod windows;
pub mod wording;
