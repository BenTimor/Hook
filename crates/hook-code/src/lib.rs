//! `hook-code`: a TypeScript sandbox with no ambient authority.
//!
//! The model writes code; the code calls the host; the host decides what a
//! function means. Nothing in this crate knows about Hook, a chat, a project or
//! an account, and nothing here touches a filesystem, a process or a network.
//!
//! There are two implementations and they are the same sandbox:
//!
//! - `quickjs.rs` evaluates in-process, on its own thread. It is what every
//!   native product uses, and it is the reference for behaviour.
//! - `worker.rs` drives a browser Worker, which evaluates the script on another
//!   thread of the page. It knows nothing about TypeScript, limits or errors
//!   because all of that is `wire.rs` and the JavaScript on the other side of
//!   it; what it owns is the host calls, which stay in Rust so the policy, the
//!   argument validation and the dispatch are the same ones every other host
//!   path uses.
//!
//! Which one a build gets is a target decision, not a policy one: a script that
//! runs in one must produce the same [`Execution`] in the other, and
//! `conformance.json` is what holds them to it.

mod wire;
pub mod wrapper;

#[cfg(not(target_arch = "wasm32"))]
mod output;
mod types;

#[cfg(not(target_arch = "wasm32"))]
mod quickjs;
#[cfg(not(target_arch = "wasm32"))]
mod transform;
#[cfg(target_arch = "wasm32")]
mod worker;

pub mod mock;

pub use types::{
    BackgroundSpec, Cancellation, CodeRuntime, Execution, ExecutionFuture, Host, HostCall,
    HostContext, HostError, HostErrorKind, HostFuture, HostImage, Limits, MaybeSend, RunRequest,
    ScriptError, ScriptErrorKind,
};
pub use wire::{FromScript, HostResponse, WireExecution, WireLimits, WireStart};
pub use wrapper::wrap;

#[cfg(not(target_arch = "wasm32"))]
pub use quickjs::QuickJsRuntime;
#[cfg(not(target_arch = "wasm32"))]
pub use transform::strip_types;
#[cfg(target_arch = "wasm32")]
pub use worker::WorkerRuntime;
