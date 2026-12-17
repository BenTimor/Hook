//! OpenAI-compatible server-sent events, parsed without any I/O.
//!
//! A provider streams `data: {json}` frames separated by a blank line and ends
//! with `data: [DONE]`. This module turns that byte stream into the four things a
//! turn needs — text, reasoning, tool calls and usage — and it does so as a pure
//! state machine so the rules can be tested against fixed scripts instead of a
//! network.
//!
//! The framing and the per-field rules are the same ones `hook-core`'s provider
//! client applies. They are duplicated rather than shared because that client is
//! built on `reqwest` and cannot exist in a page; the field rules are short and
//! the two are held together by the tests at the bottom of this file and by the
//! conformance habit the rest of the engine already uses.

use hook_engine::message::ToolCall;
use hook_engine::model::Usage;
use serde_json::Value;

/// The next complete event, if the buffer holds one.
///
/// A blank line ends an event; both `\n\n` and `\r\n\r\n` count, and the scan
/// checks the Windows form first so a `\r` is never left at the end of a frame.
pub fn take_event(buffer: &mut Vec<u8>) -> Option<String> {
    let mut index = 0;
    while index + 1 < buffer.len() {
        if buffer[index] == b'\n' && buffer[index + 1] == b'\n' {
            let event = String::from_utf8_lossy(&buffer[..index]).into_owned();
            buffer.drain(..index + 2);
            return Some(event);
        }
        if index + 3 < buffer.len() && &buffer[index..index + 4] == b"\r\n\r\n" {
            let event = String::from_utf8_lossy(&buffer[..index]).into_owned();
            buffer.drain(..index + 4);
            return Some(event);
        }
        index += 1;
    }
    None
}

/// One thing a frame said.
#[derive(Clone, Debug, PartialEq)]
pub enum Delta {
    Text(String),
    Reasoning { field: String, text: String },
    Usage(Usage),
    /// `data: [DONE]`. The stream is over; nothing after it is read.
    Done,
    /// The endpoint reported an error mid-stream.
    Error(String),
    /// A frame this build does not use: a keepalive, a role announcement, an
    /// empty delta. Not a failure.
    Ignored,
}

#[derive(Default)]
struct Slot {
    id: String,
    name: String,
    arguments: String,
}

/// Accumulates one response.
#[derive(Default)]
pub struct StreamParser {
    buffer: Vec<u8>,
    text: String,
    reasoning: String,
    reasoning_field: Option<String>,
    usage: Usage,
    slots: Vec<Slot>,
    done: bool,
    failure: Option<String>,
}

impl StreamParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed one chunk of the response body. Returns everything it completed.
    ///
    /// A frame that is not valid JSON is skipped rather than failing the turn:
    /// providers send keepalives, and one comment line must not lose a reply.
    pub fn push(&mut self, bytes: &[u8]) -> Vec<Delta> {
        if self.done || self.failure.is_some() {
            return Vec::new();
        }
        self.buffer.extend_from_slice(bytes);

        let mut out = Vec::new();
        while let Some(event) = take_event(&mut self.buffer) {
            let before = out.len();
            let mut saw_data = false;
            for line in event.lines() {
                // `event: message` and `: keepalive` lines carry nothing here.
                let Some(data) = line.trim_start().strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim();
                if data.is_empty() {
                    continue;
                }
                saw_data = true;
                if data == "[DONE]" {
                    self.done = true;
                    out.push(Delta::Done);
                    return out;
                }
                let Ok(value) = serde_json::from_str::<Value>(data) else {
                    out.push(Delta::Ignored);
                    continue;
                };
                if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
                    let message = error_text(error);
                    self.failure = Some(message.clone());
                    out.push(Delta::Error(message));
                    return out;
                }
                if let Some(usage) = value.get("usage").filter(|usage| !usage.is_null()) {
                    self.usage = parse_usage(usage);
                    out.push(Delta::Usage(self.usage));
                }
                let Some(delta) = value
                    .get("choices")
                    .and_then(|choices| choices.as_array())
                    .and_then(|choices| choices.first())
                    .and_then(|choice| choice.get("delta"))
                else {
                    continue;
                };

                if let Some(calls) = delta.get("tool_calls").and_then(|calls| calls.as_array()) {
                    for call in calls {
                        self.push_call(call);
                    }
                    // A call is only usable once its arguments are complete, so
                    // nothing is reported per frame; `tool_calls` reads the total.
                }

                // A single delta may carry visible text and reasoning at once.
                if let Some(piece) = delta.get("content").and_then(|part| part.as_str()) {
                    if !piece.is_empty() {
                        self.text.push_str(piece);
                        out.push(Delta::Text(piece.to_string()));
                    }
                }
                let reasoning = delta
                    .get("reasoning_content")
                    .map(|value| ("reasoning_content", value))
                    .or_else(|| delta.get("reasoning").map(|value| ("reasoning", value)));
                if let Some((field, value)) = reasoning {
                    if let Some(piece) = value.as_str().filter(|piece| !piece.is_empty()) {
                        self.reasoning_field
                            .get_or_insert_with(|| field.to_string());
                        self.reasoning.push_str(piece);
                        out.push(Delta::Reasoning {
                            field: field.to_string(),
                            text: piece.to_string(),
                        });
                    }
                }
            }
            // A `data:` frame that said nothing this build uses — a role
            // announcement, an empty delta — is not a failure, just not news.
            // A comment-only event never had data and is not reported at all.
            if saw_data && out.len() == before {
                out.push(Delta::Ignored);
            }
        }
        out
    }

    fn push_call(&mut self, value: &Value) {
        let index = value.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
        while self.slots.len() <= index {
            self.slots.push(Slot::default());
        }
        let slot = &mut self.slots[index];
        if let Some(id) = value.get("id").and_then(Value::as_str) {
            if !id.is_empty() {
                slot.id = id.to_string();
            }
        }
        if let Some(function) = value.get("function") {
            if let Some(name) = function.get("name").and_then(Value::as_str) {
                if !name.is_empty() {
                    slot.name.push_str(name);
                }
            }
            if let Some(arguments) = function.get("arguments").and_then(Value::as_str) {
                slot.arguments.push_str(arguments);
            }
        }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn reasoning(&self) -> Option<(&str, &str)> {
        self.reasoning_field
            .as_deref()
            .map(|field| (field, self.reasoning.as_str()))
    }

    /// The calls, in the order the provider opened them.
    ///
    /// A provider that never sent an id gets one derived from its position in
    /// this response, which is stable for the turn: the id only has to match a
    /// tool result to its call.
    pub fn tool_calls(&self) -> Vec<ToolCall> {
        self.slots
            .iter()
            .filter(|slot| !slot.name.is_empty())
            .enumerate()
            .map(|(index, slot)| ToolCall {
                id: if slot.id.is_empty() {
                    format!("call_{}_{}", self.usage.output_tokens, index)
                } else {
                    slot.id.clone()
                },
                name: slot.name.clone(),
                arguments: serde_json::from_str(&slot.arguments).unwrap_or(Value::Null),
            })
            .collect()
    }

    pub fn usage(&self) -> Usage {
        self.usage
    }

    pub fn is_done(&self) -> bool {
        self.done
    }

    pub fn failure(&self) -> Option<&str> {
        self.failure.as_deref()
    }
}

pub fn parse_usage(value: &Value) -> Usage {
    let count = |key: &str| -> u64 {
        value.get(key).and_then(Value::as_u64).unwrap_or(0)
    };
    Usage {
        input_tokens: count("prompt_tokens"),
        output_tokens: count("completion_tokens"),
        // Both spellings are in the wild: OpenAI nests it, DeepSeek reports it
        // flat. A provider that says neither leaves it at zero.
        cached_input_tokens: value
            .pointer("/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_u64)
            .or_else(|| value.get("prompt_cache_hit_tokens").and_then(Value::as_u64))
            .unwrap_or(0),
    }
}

fn error_text(error: &Value) -> String {
    error
        .get("message")
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn frame(payload: &Value) -> String {
        format!("data: {payload}\n\n")
    }

    #[test]
    fn an_event_ends_at_a_blank_line_in_either_ending() {
        let mut unix = b"data: one\n\ndata: two\n\n".to_vec();
        assert_eq!(take_event(&mut unix).as_deref(), Some("data: one"));
        assert_eq!(take_event(&mut unix).as_deref(), Some("data: two"));
        assert_eq!(take_event(&mut unix), None);

        let mut windows = b"data: one\r\n\r\n".to_vec();
        assert_eq!(take_event(&mut windows).as_deref(), Some("data: one"));
        assert!(windows.is_empty());
    }

    #[test]
    fn a_frame_split_across_chunks_is_still_one_frame() {
        let mut parser = StreamParser::new();
        assert!(parser.push(b"data: {\"choices\":[{\"delta\"").is_empty());
        let deltas = parser.push(b":{\"content\":\"hi\"}}]}\n\n");
        assert_eq!(deltas, vec![Delta::Text("hi".into())]);
        assert_eq!(parser.text(), "hi");
    }

    #[test]
    fn text_and_reasoning_arrive_independently() {
        let mut parser = StreamParser::new();
        let chunk = format!(
            "{}{}",
            frame(&json!({"choices":[{"delta":{"reasoning_content":"thinking"}}]})),
            frame(&json!({"choices":[{"delta":{"content":"answer"}}]})),
        );
        let deltas = parser.push(chunk.as_bytes());
        assert_eq!(
            deltas,
            vec![
                Delta::Reasoning { field: "reasoning_content".into(), text: "thinking".into() },
                Delta::Text("answer".into()),
            ]
        );
        assert_eq!(parser.reasoning(), Some(("reasoning_content", "thinking")));
        assert_eq!(parser.text(), "answer");
    }

    #[test]
    fn tool_call_arguments_are_joined_across_frames() {
        let mut parser = StreamParser::new();
        let chunk = format!(
            "{}{}{}",
            frame(&json!({"choices":[{"delta":{"tool_calls":[
                {"index":0,"id":"call_1","function":{"name":"execute_code","arguments":"{\"mach"}}
            ]}}]})),
            frame(&json!({"choices":[{"delta":{"tool_calls":[
                {"index":0,"function":{"arguments":"ine\":\"studio\"}"}}
            ]}}]})),
            "data: [DONE]\n\n",
        );
        let deltas = parser.push(chunk.as_bytes());
        assert!(deltas.contains(&Delta::Done));
        let calls = parser.tool_calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "call_1");
        assert_eq!(calls[0].name, "execute_code");
        assert_eq!(calls[0].arguments, json!({ "machine": "studio" }));
    }

    #[test]
    fn an_error_frame_ends_the_stream_with_its_message() {
        let mut parser = StreamParser::new();
        let deltas = parser.push(
            frame(&json!({"error":{"message":"upstream said no"}})).as_bytes(),
        );
        assert_eq!(deltas, vec![Delta::Error("upstream said no".into())]);
        assert_eq!(parser.failure(), Some("upstream said no"));
    }

    #[test]
    fn usage_reads_both_spellings_of_a_cache_hit() {
        let openai = parse_usage(&json!({
            "prompt_tokens": 100, "completion_tokens": 20,
            "prompt_tokens_details": { "cached_tokens": 60 }
        }));
        assert_eq!(
            openai,
            Usage { input_tokens: 100, output_tokens: 20, cached_input_tokens: 60 }
        );
        let deepseek = parse_usage(&json!({
            "prompt_tokens": 10, "completion_tokens": 2, "prompt_cache_hit_tokens": 8
        }));
        assert_eq!(deepseek.cached_input_tokens, 8);
    }

    #[test]
    fn a_keepalive_is_not_a_failure_and_not_news() {
        let mut parser = StreamParser::new();
        // An SSE comment carries no data, so there is nothing to report.
        assert!(parser.push(b": keepalive\n\n").is_empty());
        // A `data:` frame with nothing this build uses is reported as such.
        assert_eq!(
            parser.push(frame(&json!({ "choices": [] })).as_bytes()),
            vec![Delta::Ignored]
        );
        assert_eq!(parser.failure(), None);
    }
}
