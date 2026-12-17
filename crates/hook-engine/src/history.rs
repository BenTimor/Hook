//! The conversation as a provider reads it, and how reasoning is replayed.
//!
//! This is the **append-only** half of a request: the system message first, then
//! every stored turn in order, with nothing rewritten. It lives beside [`Message`]
//! because both Hook's backend and a browser instance have to produce the same
//! JSON — a second serializer is how a cached prefix quietly stops matching.
//!
//! [`Message`]: crate::message::Message

use serde_json::{json, Value};

use crate::message::{Message, Role};


/// How reasoning from previous assistant turns is replayed to the provider.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReasoningEcho {
    Off,
    /// Use the field this message was streamed in, falling back to
    /// `reasoning_content` for messages stored before the field was recorded.
    Auto,
    Fixed(String),
}


impl ReasoningEcho {
    /// Field name to use for one assistant message, if any.
    pub fn field_for(&self, recorded: Option<&str>) -> Option<String> {
        match self {
            ReasoningEcho::Off => None,
            ReasoningEcho::Fixed(name) => Some(name.clone()),
            ReasoningEcho::Auto => Some(
                recorded
                    .filter(|name| !name.is_empty())
                    .unwrap_or("reasoning_content")
                    .to_string(),
            ),
        }
    }
}


pub fn provider_history(
    system: &str,
    messages: &[Message],
    echo: &ReasoningEcho,
    require_reasoning: bool,
) -> Vec<Value> {
    let mut history = vec![json!({ "role": "system", "content": system })];
    for message in messages {
        match message.role {
            Role::System | Role::Compaction => {
                history.push(json!({ "role": "system", "content": message.content }));
            }
            Role::User => {
                if message.images.is_empty() {
                    history.push(json!({ "role": "user", "content": message.content }));
                } else {
                    let mut parts = vec![json!({ "type": "text", "text": message.content })];
                    for image in &message.images {
                        parts.push(json!({
                            "type": "image_url",
                            "image_url": { "url": image.data_url }
                        }));
                    }
                    history.push(json!({ "role": "user", "content": parts }));
                }
            }
            Role::Assistant => {
                if let Some(entry) = provider_assistant(message, echo, require_reasoning) {
                    history.push(entry);
                }
            }
            Role::Tool => {
                if let Some(result) = &message.tool_result {
                    history.push(json!({
                        "role": "tool",
                        "tool_call_id": result.call_id,
                        "content": message.content,
                    }));
                }
            }
        }
    }
    history
}



pub fn provider_assistant(
    message: &Message,
    echo: &ReasoningEcho,
    require_reasoning: bool,
) -> Option<Value> {
    let empty_text = message.content.trim().is_empty();
    if empty_text && message.tool_calls.is_empty() {
        return None;
    }

    let mut object = serde_json::Map::new();
    object.insert("role".into(), json!("assistant"));
    object.insert(
        "content".into(),
        if empty_text {
            Value::Null
        } else {
            json!(message.content)
        },
    );
    if !message.tool_calls.is_empty() {
        object.insert(
            "tool_calls".into(),
            Value::Array(
                message
                    .tool_calls
                    .iter()
                    .map(|call| {
                        json!({
                            "id": call.id,
                            "type": "function",
                            "function": {
                                "name": call.name,
                                "arguments": arguments_text(&call.arguments),
                            }
                        })
                    })
                    .collect(),
            ),
        );
    }
    if let Some(field) = echo.field_for(message.reasoning_field.as_deref()) {
        match message
            .reasoning
            .as_deref()
            .filter(|text| !text.trim().is_empty())
        {
            Some(reasoning) => {
                object.insert(field, json!(reasoning));
            }
            None if require_reasoning => {
                object.insert(field, json!(""));
            }
            None => {}
        }
    }
    Some(Value::Object(object))
}


pub fn arguments_text(value: &Value) -> String {
    if let Value::String(text) = value {
        if serde_json::from_str::<Value>(text).is_ok() {
            return text.clone();
        }
    }
    serde_json::to_string(value).unwrap_or_else(|_| "{}".into())
}
