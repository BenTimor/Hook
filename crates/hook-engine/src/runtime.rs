//! Which sandbox runs a script.
//!
//! The machine is on `execute_code`, for the whole script. A product maps a
//! machine name to the runtime that can serve it: the local QuickJS runtime
//! here, a relayed one elsewhere, and a clear error for a machine that is not
//! connected. The loop never guesses.

use std::sync::Arc;

use hook_code::CodeRuntime;

pub trait RuntimeBook: hook_code::MaybeSend {
    fn runtime_for(&self, machine: &str) -> Arc<dyn CodeRuntime>;
}

/// One runtime for every machine. Tests use it, and so does a product that has
/// no other machine to reach.
pub struct FixedRuntime(pub Arc<dyn CodeRuntime>);

impl RuntimeBook for FixedRuntime {
    fn runtime_for(&self, _machine: &str) -> Arc<dyn CodeRuntime> {
        self.0.clone()
    }
}
