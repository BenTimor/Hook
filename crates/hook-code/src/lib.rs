//! `hook-code`: a TypeScript sandbox with no ambient authority.
//!
//! The model writes code; the code calls the host; the host decides what a
//! function means. Nothing in this crate knows about Hook, a chat, a project or
//! an account, and nothing here touches a filesystem, a process or a network.

#[cfg(not(target_arch = "wasm32"))]
mod output;
mod types;

#[cfg(not(target_arch = "wasm32"))]
mod quickjs;
#[cfg(not(target_arch = "wasm32"))]
mod transform;
#[cfg(target_arch = "wasm32")]
mod stub;

pub mod mock;

pub use types::{
    Cancellation, CodeRuntime, Execution, Host, HostCall, HostContext, HostError, HostErrorKind,
    HostImage, Limits, RunRequest, ScriptError, ScriptErrorKind,
};

#[cfg(not(target_arch = "wasm32"))]
pub use quickjs::QuickJsRuntime;
#[cfg(not(target_arch = "wasm32"))]
pub use transform::strip_types;
#[cfg(target_arch = "wasm32")]
pub use stub::QuickJsRuntime;
