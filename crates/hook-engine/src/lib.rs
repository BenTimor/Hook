//! `hook-engine`: one agent loop.
//!
//! The model is given one system message and one tool. When it writes a script,
//! the script runs on a machine through `hook-code` and the transcript grows by
//! one call and one result. There is no second kind of conversation and no
//! second loop.

pub mod engine;
pub mod events;
pub mod history;
pub mod machines;
pub mod message;
pub mod model;
pub mod runtime;
pub mod steer;
pub mod testing;
pub mod tool;
pub mod request;

pub use engine::{
    format_execution, Engine, EngineConfig, EngineError, Reload, RoundFuture, RoundHook,
    RoundUpdate, TurnInput, TurnOutcome, TurnStop,
};
pub use events::{EngineEvent, EventSink, NoopSink};
pub use history::ReasoningEcho;
pub use hook_code::Cancellation;
pub use message::{ImagePart, Message, Role, ToolCall, ToolResult};
pub use model::{Completion, Model, ModelError, Request, StopReason, ToolSchema, Usage};
pub use runtime::{FixedRuntime, RuntimeBook};
pub use steer::{Steer, SteerHandle};
pub use testing::ScriptedModel;
pub use tool::{ExecuteCode, ToolError, EXECUTE_CODE};
pub use request::{chat_body, request_headers, tool_schemas, ChatBody, RequestHeaders, RequestIdentity};
