//! What the loop tells the outside world while it runs.
//!
//! A product maps these onto its own stream. The engine never names a window, a
//! chat or a `StreamEvent`.

use serde_json::Value;

use crate::model::Usage;

#[derive(Clone, Debug)]
pub enum EngineEvent {
    TextDelta(String),
    ReasoningDelta(String),
    /// A script started. The model named the machine; the host resolved it.
    /// The call travels too, so a window can draw the code while it runs
    /// instead of waiting for the turn to end.
    ToolStarted {
        id: String,
        name: String,
        arguments: Value,
        machine: String,
        /// The model's own name for this run, which the status line shows
        /// instead of "Thinking" until the script says otherwise.
        title: String,
    },
    ToolFinished {
        id: String,
        output: String,
        ok: bool,
        duration_ms: u64,
        error: Option<String>,
    },
    /// One model round's usage. The turn keeps the sum.
    Usage(Usage),
}

pub trait EventSink: hook_code::MaybeSend {
    fn event(&self, event: EngineEvent);
}

/// For tests and for a host with no window.
pub struct NoopSink;

impl EventSink for NoopSink {
    fn event(&self, _event: EngineEvent) {}
}
