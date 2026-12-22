//! The model boundary.
//!
//! The engine asks one question: given this system message, this history and
//! this one tool, what does the model say next? Streaming, retries, provider
//! JSON and credentials live behind this trait.

use std::fmt;
use std::time::Duration;

use serde_json::Value;

use crate::events::EventSink;
use crate::message::Message;
use hook_code::Cancellation;

#[derive(Clone, Debug)]
pub struct ToolSchema {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Clone, Debug)]
pub struct Request {
    pub system: String,
    pub messages: Vec<Message>,
    pub tools: Vec<ToolSchema>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Input tokens the provider served from its cache, when it says.
    pub cached_input_tokens: u64,
}

impl Usage {
    pub fn add(&mut self, other: Usage) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
        self.cached_input_tokens = self
            .cached_input_tokens
            .saturating_add(other.cached_input_tokens);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopReason {
    End,
    ToolCall,
    Length,
    ContentFilter,
    /// The stream was cut short by the engine itself: a new message arrived
    /// while the model was answering, and the engine asked the adapter to stop
    /// and hand back what had been said so far. The message of such a
    /// completion is that partial text, and carries no tool calls.
    Interrupted,
}


#[derive(Clone, Debug)]
pub enum ModelError {
    Cancelled,
    Failed(String),
    RateLimited {
        message: String,
        retry_after: Option<Duration>,
    },
}

impl fmt::Display for ModelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Cancelled => f.write_str("the turn was stopped"),
            Self::Failed(message) => f.write_str(message),
            Self::RateLimited {
                message,
                retry_after,
            } => match retry_after {
                Some(delay) => write!(f, "{message} (retry after {}s)", delay.as_secs()),
                None => f.write_str(message),
            },
        }
    }
}

impl std::error::Error for ModelError {}

#[derive(Clone, Debug)]
pub struct Completion {
    pub message: Message,
    pub usage: Usage,
    pub stop: StopReason,
    /// Milliseconds the provider's stream was in flight for this round. Zero
    /// when the model did not say; the engine sums it across a turn so the
    /// window can show the average generation speed without counting the time
    /// scripts spent running.
    pub stream_ms: u64,
}

impl Completion {
    pub fn text(content: impl Into<String>) -> Self {
        Self {
            message: Message::assistant(content),
            usage: Usage::default(),
            stop: StopReason::End,
            stream_ms: 0,
        }
    }

    pub fn call(content: impl Into<String>, id: impl Into<String>, arguments: Value) -> Self {
        Self {
            message: Message::assistant_call(
                content,
                crate::message::ToolCall {
                    id: id.into(),
                    name: crate::tool::EXECUTE_CODE.into(),
                    arguments,
                },
            ),
            usage: Usage::default(),
            stop: StopReason::ToolCall,
            stream_ms: 0,
        }
    }

    pub fn with_usage(mut self, usage: Usage) -> Self {
        self.usage = usage;
        self
    }

    /// How long this round's stream was live, in milliseconds.
    pub fn with_stream_ms(mut self, stream_ms: u64) -> Self {
        self.stream_ms = stream_ms;
        self
    }

    /// A round the engine interrupted because a new message arrived: what the
    /// model had already said stands, as an ordinary assistant message.
    pub fn interrupted(message: Message) -> Self {
        Self {
            message,
            usage: Usage::default(),
            stop: StopReason::Interrupted,
            stream_ms: 0,
        }
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait Model: hook_code::MaybeSend {
    /// Streams into `events` and returns the complete message. A cancelled turn
    /// returns `ModelError::Cancelled`; the engine does not call again.
    async fn complete(
        &self,
        request: &Request,
        events: &dyn EventSink,
        cancel: &Cancellation,
    ) -> Result<Completion, ModelError>;
}
