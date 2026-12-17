//! The conversation shape the engine owns.
//!
//! This is deliberately smaller than a stored chat: it carries what a model
//! reads, and nothing about a window. A product converts its own messages into
//! these on the way in and back on the way out.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
    /// A hidden summary written by compaction. It sits where the cut happened
    /// and is replayed in place, never rewritten.
    Compaction,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::User => "user",
            Self::Assistant => "assistant",
            Self::Tool => "tool",
            Self::Compaction => "compaction",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolResult {
    pub call_id: String,
    pub content: String,
    pub is_error: bool,
}

/// A picture attached to a message.
///
/// The host resolves it before the request is built, because the engine has no
/// filesystem. A data URL is what every provider speaks, so that is what
/// crosses the boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImagePart {
    pub data_url: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Message {
    pub role: Role,
    pub content: String,
    /// Set only on an assistant message that asked for scripts. One is the
    /// normal case; the list stays because an endpoint may return several and
    /// an older chat may hold a batch.
    pub tool_calls: Vec<ToolCall>,
    /// Set only on a tool message.
    pub tool_result: Option<ToolResult>,
    pub images: Vec<ImagePart>,
    /// Hidden from the simple view but still replayed to the model.
    pub hidden: bool,
    /// Thinking models require the reasoning that produced the turn to be
    /// replayed in the same field. The host decides which field; this is the
    /// text that goes in it.
    pub reasoning: Option<String>,
    pub reasoning_field: Option<String>,
}

impl Default for Message {
    fn default() -> Self {
        Self {
            role: Role::User,
            content: String::new(),
            tool_calls: Vec::new(),
            tool_result: None,
            images: Vec::new(),
            hidden: false,
            reasoning: None,
            reasoning_field: None,
        }
    }
}

impl Message {
    pub fn system(content: impl Into<String>) -> Self {
        Self {
            role: Role::System,
            content: content.into(),
            ..Self::default()
        }
    }

    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            content: content.into(),
            ..Self::default()
        }
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: Role::Assistant,
            content: content.into(),
            ..Self::default()
        }
    }

    pub fn assistant_call(content: impl Into<String>, call: ToolCall) -> Self {
        Self::assistant_with_calls(content, vec![call])
    }

    pub fn assistant_with_calls(content: impl Into<String>, calls: Vec<ToolCall>) -> Self {
        Self {
            role: Role::Assistant,
            content: content.into(),
            tool_calls: calls,
            ..Self::default()
        }
    }

    pub fn tool_result(call_id: impl Into<String>, content: impl Into<String>, is_error: bool) -> Self {
        let content = content.into();
        Self {
            role: Role::Tool,
            // The text lives in both places on purpose: `content` is what every
            // adapter reads, `tool_result` is the structured half the loop uses.
            content: content.clone(),
            tool_result: Some(ToolResult {
                call_id: call_id.into(),
                content,
                is_error,
            }),
            ..Self::default()
        }
    }

    pub fn compaction(summary: impl Into<String>) -> Self {
        Self {
            role: Role::Compaction,
            content: summary.into(),
            hidden: true,
            ..Self::default()
        }
    }

    pub fn with_images(mut self, images: Vec<ImagePart>) -> Self {
        self.images = images;
        self
    }

    pub fn has_call(&self) -> bool {
        !self.tool_calls.is_empty()
    }
}
