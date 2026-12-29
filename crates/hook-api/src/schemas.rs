//! Every tool's schema, grouped by the family that owns it.
//!
//! One function is one entry here and one implementation in `hook-core`. The
//! split is deliberate: the entry is data and has to be reachable from a build
//! that cannot link `hook-core`, while the implementation reads a real file, a
//! real account or a real machine.
//!
//! Adding a function is still one schema and one implementation — the schema
//! just lives beside its siblings here instead of inside the module that runs
//! it. `api::tests` fails if an entry has no path or a path does not map back to
//! the tool the host dispatches to.

pub mod cleanup;
pub mod docs;
pub mod history;
pub mod jobs;
pub mod local;
pub mod memory;
pub mod pictures;
pub mod subagents;
pub mod tools;
pub mod workspace;
