use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use hook_engine::request::{self, RequestHeaders, RequestIdentity};

use crate::config::HarnessConfig;
use crate::state::AppState;
use crate::store::{ToolCallRecord, Usage};

/// Cooperative cancellation shared between the command layer and the stream loop.
#[derive(Clone)]
pub struct CancelToken {
    flag: Arc<AtomicBool>,
    notify: Arc<tokio::sync::Notify>,
}

impl CancelToken {
    pub fn new() -> Self {
        Self {
            flag: Arc::new(AtomicBool::new(false)),
            notify: Arc::new(tokio::sync::Notify::new()),
        }
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        // `notify_one` stores a permit when nobody is waiting, so a cancel that
        // lands before the loop starts awaits is still observed.
        self.notify.notify_one();
    }

    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    /// Wait until someone cancels. Cancel-safe enough for a `select!`: the
    /// permit is stored, so a cancel that lands first still wins.
    pub(crate) async fn wait(&self) {
        if self.is_cancelled() {
            return;
        }
        self.notify.notified().await;
    }
}

pub enum Chunk {
    Text(String),
    Reasoning(String),
}

/// Which part of Hook is making the request. These values travel as headers
/// so the proxy can attribute usage to a conversation or a coding-agent run.
#[derive(Debug, Clone)]
pub struct RequestContext {
    pub chat_id: String,
    pub agent_id: Option<String>,
    pub surface: &'static str,
    /// The user message this request belongs to. Every model call of one turn
    /// repeats it, which is how the proxy counts messages rather than requests.
    pub message_id: Option<String>,
    /// Headed for the user's own endpoint: send none of Hook's headers.
    pub byok: bool,
}

impl RequestContext {
    pub fn chat(chat_id: impl Into<String>) -> Self {
        Self {
            chat_id: chat_id.into(),
            agent_id: None,
            surface: "chat",
            message_id: None,
            byok: false,
        }
    }

    pub fn for_message(mut self, message_id: Option<String>) -> Self {
        self.message_id = message_id;
        self
    }

    pub fn byok(mut self, byok: bool) -> Self {
        self.byok = byok;
        self
    }
}

/// One finished assistant response, tool calls included.
pub struct Completion {
    pub text: String,
    pub reasoning: String,
    /// Field the reasoning streamed in, so it can be replayed verbatim.
    pub reasoning_field: Option<String>,
    pub tool_calls: Vec<ToolCallRecord>,
    pub usage: Option<Usage>,
    /// Milliseconds the provider's stream was live: from the response arriving
    /// to the stream ending. Zero for a response that was not streamed.
    pub stream_ms: u64,
}

pub enum Outcome {
    Completed(Completion),
    /// The stream was cancelled (Stop, or the round's cancellation when a new
    /// message arrived). The completion carries what had been said so far, so a
    /// steered turn keeps the words the person already saw; tool calls that were
    /// half-streamed are not part of it.
    Cancelled(Completion),
}

/// Accumulates streamed `tool_calls` fragments by index.
#[derive(Default)]
struct ToolCallAccumulator {
    slots: Vec<(String, String, String)>,
}

impl ToolCallAccumulator {
    fn push(&mut self, value: &serde_json::Value) {
        let index = value
            .get("index")
            .and_then(|i| i.as_u64())
            .unwrap_or(0) as usize;
        while self.slots.len() <= index {
            self.slots.push((String::new(), String::new(), String::new()));
        }
        let slot = &mut self.slots[index];
        if let Some(id) = value.get("id").and_then(|v| v.as_str()) {
            if !id.is_empty() {
                slot.0 = id.to_string();
            }
        }
        if let Some(function) = value.get("function") {
            if let Some(name) = function.get("name").and_then(|v| v.as_str()) {
                if !name.is_empty() {
                    slot.1.push_str(name);
                }
            }
            if let Some(args) = function.get("arguments").and_then(|v| v.as_str()) {
                slot.2.push_str(args);
            }
        }
    }

    fn finish(self) -> Vec<ToolCallRecord> {
        self.slots
            .into_iter()
            .filter(|(_, name, _)| !name.is_empty())
            .map(|(id, name, arguments)| ToolCallRecord {
                id: if id.is_empty() {
                    format!("call_{}", uuid::Uuid::new_v4().simple())
                } else {
                    id
                },
                name,
                arguments,
            })
            .collect()
    }
}

/// The headers one request carries, from the one rule every product shares
/// (`hook_engine::request::request_headers`): Hook's attribution for its own
/// proxy, and what a provider itself demands — OpenCode's conversation session.
fn request_headers(cfg: &HarnessConfig, context: &RequestContext) -> RequestHeaders {
    let version = crate::version::current();
    request::request_headers(
        &cfg.provider.endpoint(),
        &RequestIdentity {
            // The window and the phone both link this crate and have always
            // named themselves the desktop client.
            product: "hook-desktop",
            version: &version,
            surface: context.surface,
            chat_id: &context.chat_id,
            agent_id: context.agent_id.as_deref(),
            message_id: context.message_id.as_deref(),
        },
        context.byok,
    )
}

fn chat_request(
    client: &reqwest::Client,
    cfg: &HarnessConfig,
    token: &str,
    context: &RequestContext,
    messages: &[serde_json::Value],
    tools: Option<&serde_json::Value>,
) -> reqwest::RequestBuilder {
    let mut request = client
        .post(cfg.provider.endpoint())
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .bearer_auth(token)
        .json(&build_body(cfg, messages, tools));
    let shared = request_headers(cfg, context);
    for (name, value) in &shared.attribution {
        request = request.header(name.as_str(), value.as_str());
    }

    for (name, value) in &cfg.provider.headers {
        if !shared
            .automatic
            .iter()
            .any(|(key, _)| key.eq_ignore_ascii_case(name))
        {
            request = request.header(name, value);
        }
    }

    for (name, value) in &shared.automatic {
        request = request.header(name.as_str(), value.as_str());
    }
    if let Some(user_agent) = shared.user_agent {
        request = request.header(reqwest::header::USER_AGENT, user_agent);
    }
    request
}

/// One request, one stream. A connect that never reaches the endpoint is
/// retried twice before failing; a stream that has started is never replayed.
/// There is deliberately no overall or idle deadline: a model that reasons for
/// minutes before its first token, or an agent that works through a long job,
/// must not be cut off. Stop is the way out.
pub async fn stream_chat<F>(
    cfg: &HarnessConfig,
    token: &str,
    context: &RequestContext,
    messages: &[serde_json::Value],
    tools: Option<&serde_json::Value>,
    cancel: CancelToken,
    mut on_chunk: F,
) -> Result<Outcome, String>
where
    F: FnMut(Chunk) + Send,
{
    if token.trim().is_empty() {
        return Err("Sign in to Hook to send messages.".into());
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .pool_idle_timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    // A connect failure is the network, not the conversation: the request
    // never reached the endpoint, so it is tried twice more before the turn
    // is told it failed. Only `send` errors that never got a response are
    // retried — a stream that has started is never replayed.
    const CONNECT_ATTEMPTS: usize = 3;
    let mut attempt = 1;
    let response = loop {
        let request = chat_request(&client, cfg, token, context, messages, tools);
        // Stop must not wait for the provider to answer: a reasoning model (or
        // a proxy in front of one) can hold the response headers for a long
        // time before its first token, and the person already pressed Stop.
        let sent = tokio::select! {
            _ = cancel.wait() => {
                return Ok(Outcome::Cancelled(Completion {
                    text: String::new(),
                    reasoning: String::new(),
                    reasoning_field: None,
                    tool_calls: Vec::new(),
                    usage: None,
                    stream_ms: 0,
                }));
            }
            result = request.send() => result,
        };
        match sent {
            Ok(response) => break response,
            Err(error)
                if error.is_connect() && !error.is_timeout() && attempt < CONNECT_ATTEMPTS =>
            {
                let delay = Duration::from_millis(400 * 2u64.pow((attempt - 1) as u32));
                tokio::select! {
                    _ = cancel.wait() => {
                        return Ok(Outcome::Cancelled(Completion {
                            text: String::new(),
                            reasoning: String::new(),
                            reasoning_field: None,
                            tool_calls: Vec::new(),
                            usage: None,
                            stream_ms: 0,
                        }));
                    }
                    _ = tokio::time::sleep(delay) => {}
                }
                attempt += 1;
            }
            Err(error) => {
                return Err(if error.is_connect() {
                    format!(
                        "Could not connect to {}. Check the endpoint in the build config.",
                        cfg.provider.host()
                    )
                } else if error.is_timeout() {
                    "The provider took too long to respond.".to_string()
                } else {
                    format!("Request failed: {error}")
                });
            }
        }
    };

    let status = response.status();
    if !status.is_success() {
        let raw = response.text().await.unwrap_or_default();
        return Err(provider_error(status.as_u16(), &raw));
    }

    let is_sse = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.contains("event-stream"))
        .unwrap_or(true);

    if !is_sse {
        let raw = response.text().await.unwrap_or_default();
        let value: serde_json::Value = serde_json::from_str(&raw)
            .map_err(|_| format!("Unexpected response: {}", truncate_for_error(&raw)))?;
        if let Some(err) = value.get("error") {
            return Err(error_text(err));
        }
        let content = value
            .pointer("/choices/0/message/content")
            .and_then(|c| c.as_str())
            .or_else(|| value.pointer("/choices/0/text").and_then(|c| c.as_str()))
            .unwrap_or_default();
        if !content.is_empty() {
            on_chunk(Chunk::Text(content.to_string()));
        }
        let usage = value.get("usage").filter(|u| !u.is_null()).map(parse_usage);
        let tool_calls = value
            .pointer("/choices/0/message/tool_calls")
            .and_then(|c| c.as_array())
            .map(|calls| {
                calls
                    .iter()
                    .filter_map(|call| {
                        let name = call.pointer("/function/name")?.as_str()?.to_string();
                        Some(ToolCallRecord {
                            id: call
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or_default()
                                .to_string(),
                            name,
                            arguments: call
                                .pointer("/function/arguments")
                                .and_then(|v| v.as_str())
                                .unwrap_or_default()
                                .to_string(),
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let reasoning_field = if value
            .pointer("/choices/0/message/reasoning_content")
            .and_then(|c| c.as_str())
            .map(|c| !c.is_empty())
            .unwrap_or(false)
        {
            Some("reasoning_content".to_string())
        } else {
            None
        };
        let reasoning = value
            .pointer("/choices/0/message/reasoning_content")
            .or_else(|| value.pointer("/choices/0/message/reasoning"))
            .and_then(|c| c.as_str())
            .unwrap_or_default()
            .to_string();
        return Ok(Outcome::Completed(Completion {
            text: content.to_string(),
            reasoning,
            reasoning_field,
            tool_calls,
            usage,
            stream_ms: 0,
        }));
    }

    // The generation clock runs from the moment the endpoint answered to the
    // moment its stream ended: time spent generating tokens and nothing else.
    // Scripts running between rounds are outside it, which is the point.
    let streaming_since = std::time::Instant::now();
    let mut stream = response.bytes_stream();
    let mut buffer: Vec<u8> = Vec::new();
    let mut usage: Option<Usage> = None;
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut reasoning_field: Option<String> = None;
    let mut tool_calls = ToolCallAccumulator::default();

    'outer: loop {
        let next = tokio::select! {
            _ = cancel.wait() => return Ok(Outcome::Cancelled(Completion {
                text,
                reasoning,
                reasoning_field,
                tool_calls: Vec::new(),
                usage,
                stream_ms: streaming_since.elapsed().as_millis().min(u64::MAX as u128) as u64,
            })),
            next = stream.next() => next,
        };

        let Some(chunk) = next else { break };
        let chunk = chunk.map_err(|e| format!("Stream interrupted: {e}"))?;
        buffer.extend_from_slice(&chunk);

        while let Some(event) = take_sse_event(&mut buffer) {
            for line in event.lines() {
                let Some(data) = line.trim_start().strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim();
                if data.is_empty() {
                    continue;
                }
                if data == "[DONE]" {
                    break 'outer;
                }
                let Ok(value) = serde_json::from_str::<serde_json::Value>(data) else {
                    continue;
                };
                if let Some(err) = value.get("error").filter(|e| !e.is_null()) {
                    return Err(error_text(err));
                }
                if let Some(u) = value.get("usage").filter(|u| !u.is_null()) {
                    usage = Some(parse_usage(u));
                }
                let Some(choice) = value
                    .get("choices")
                    .and_then(|c| c.as_array())
                    .and_then(|c| c.first())
                else {
                    continue;
                };
                let Some(delta) = choice.get("delta") else {
                    continue;
                };
                if let Some(calls) = delta.get("tool_calls").and_then(|c| c.as_array()) {
                    for call in calls {
                        tool_calls.push(call);
                    }
                }
                // A single delta may carry visible text and reasoning at once,
                // so both are read independently.
                if let Some(part) = delta.get("content").and_then(|c| c.as_str()) {
                    if !part.is_empty() {
                        text.push_str(part);
                        on_chunk(Chunk::Text(part.to_string()));
                    }
                }
                let reasoning_part = delta
                    .get("reasoning_content")
                    .map(|value| ("reasoning_content", value))
                    .or_else(|| delta.get("reasoning").map(|value| ("reasoning", value)));
                if let Some((field, value)) = reasoning_part {
                    if let Some(piece) = value.as_str().filter(|piece| !piece.is_empty()) {
                        reasoning_field.get_or_insert_with(|| field.to_string());
                        reasoning.push_str(piece);
                        on_chunk(Chunk::Reasoning(piece.to_string()));
                    }
                }
            }
        }

        if cancel.is_cancelled() {
            return Ok(Outcome::Cancelled(Completion {
                text,
                reasoning,
                reasoning_field,
                tool_calls: Vec::new(),
                usage,
                stream_ms: streaming_since.elapsed().as_millis().min(u64::MAX as u128) as u64,
            }));
        }
    }

    Ok(Outcome::Completed(Completion {
        text,
        reasoning,
        reasoning_field,
        tool_calls: tool_calls.finish(),
        usage,
        stream_ms: streaming_since.elapsed().as_millis().min(u64::MAX as u128) as u64,
    }))
}

/// The request body, from the one builder every product shares
/// (`hook_engine::request::chat_body`), so the desktop and the tab send the same
/// fields — `tool_choice`, `stream_options` and the reasoning level included.
fn build_body(
    cfg: &HarnessConfig,
    messages: &[serde_json::Value],
    tools: Option<&serde_json::Value>,
) -> serde_json::Value {
    let reasoning_param = cfg.provider.reasoning_param();
    let mut body = request::chat_body(&request::ChatBody {
        model: &cfg.model.name,
        messages,
        tools,
        include_usage: cfg.provider.stream_usage,
        reasoning: cfg
            .model
            .thinking_level()
            .map(|level| (reasoning_param, level)),
        temperature: cfg.model.temperature,
        max_tokens: cfg.model.max_tokens,
    });
    // Fields the endpoint's own configuration adds, applied last.
    if let Some(map) = body.as_object_mut() {
        for (key, value) in &cfg.provider.extra {
            map.insert(key.clone(), value.clone());
        }
    }
    body
}

/// Pull one complete SSE frame out of the buffer, handling both LF and CRLF.
fn take_sse_event(buffer: &mut Vec<u8>) -> Option<String> {
    let mut i = 0;
    while i + 1 < buffer.len() {
        if buffer[i] == b'\n' && buffer[i + 1] == b'\n' {
            let event = String::from_utf8_lossy(&buffer[..i]).into_owned();
            buffer.drain(..i + 2);
            return Some(event);
        }
        if i + 3 < buffer.len() && &buffer[i..i + 4] == b"\r\n\r\n" {
            let event = String::from_utf8_lossy(&buffer[..i]).into_owned();
            buffer.drain(..i + 4);
            return Some(event);
        }
        i += 1;
    }
    None
}

fn parse_usage(value: &serde_json::Value) -> Usage {
    let prompt = value
        .get("prompt_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    Usage {
        prompt_tokens: prompt as u32,
        completion_tokens: value
            .get("completion_tokens")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32,
        // One round's usage frame describes the context that produced it; the
        // turn runner replaces both numbers on the stored answer when it sums
        // the turn.
        context_tokens: prompt as u32,
        stream_ms: 0,
    }
}

fn error_text(err: &serde_json::Value) -> String {
    if let Some(message) = err.get("message").and_then(|m| m.as_str()) {
        return message.to_string();
    }
    if let Some(message) = err.as_str() {
        return message.to_string();
    }
    truncate_for_error(&err.to_string())
}

fn provider_error(status: u16, raw: &str) -> String {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(raw) {
        if let Some(err) = value.get("error") {
            return format!("{status} · {}", error_text(err));
        }
        if let Some(message) = value.get("message").and_then(|m| m.as_str()) {
            return format!("{status} · {message}");
        }
    }
    format!("{status} · {}", truncate_for_error(raw))
}

fn truncate_for_error(raw: &str) -> String {
    let clean = raw.trim().replace('\n', " ");
    if clean.is_empty() {
        return "Empty response".into();
    }
    crate::store::truncate(&clean, 320)
}

/// What the endpoint says the model can do, read from its `/models` card.
/// Capabilities are a property of the model, not of a build flag: the config
/// carries none.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Capabilities {
    /// The endpoint answered and the model's card was in the list.
    pub known: bool,
    /// The model accepts image parts.
    pub vision: bool,
    /// The model the endpoint named in its answer, when it named one. It differs
    /// from the name asked for when the service resolves a default (`hook`) to
    /// the deployment's own model, and that model is the one worth remembering.
    pub model: Option<String>,
    /// The context window the card published, when it published one.
    pub context: Option<u64>,
}

/// One card from an endpoint's `/models`: what an answer belongs to.
///
/// Three facts are kept, and all are optional because a card may say nothing about
/// any of them: whether the model reads pictures, how many tokens its window holds,
/// and which thinking levels it accepts. A card without an id is not a card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Card {
    pub id: String,
    /// `None` when the card says nothing about image parts. Silence is not a
    /// "no": see [`ModelCards::sees`].
    pub vision: Option<bool>,
    /// The window, in tokens. Compaction measures against it — a build's config
    /// knows what was compiled, not what the chat's model was switched to.
    pub context: Option<u64>,
    /// The thinking levels the endpoint says this model takes. `None` when the
    /// card is silent, which is not "no levels": the picker then offers the
    /// names every thinking model here understands.
    pub thinking: Option<Vec<String>>,
}

impl Card {
    fn from_json(value: &serde_json::Value) -> Option<Self> {
        Some(Self {
            id: value.get("id")?.as_str()?.to_string(),
            vision: stated_vision(value),
            context: stated_context(value),
            thinking: stated_thinking(value),
        })
    }
}

/// The thinking levels a card publishes, under any of the names a gateway uses.
///
/// Only an array of short words counts. A gateway that answers `"thinking": true`
/// is saying that the model thinks, not what to call its levels, and an invented
/// list would be a level the endpoint refuses.
pub fn stated_thinking(card: &serde_json::Value) -> Option<Vec<String>> {
    let raw = [
        "thinking_levels",
        "supported_reasoning_efforts",
        "reasoning_efforts",
        "thinking",
    ]
    .iter()
    .find_map(|name| card.get(*name))?
    .as_array()?;
    let mut levels: Vec<String> = Vec::new();
    for value in raw {
        let Some(text) = value.as_str() else { continue };
        let level = text.trim().to_ascii_lowercase();
        if level.is_empty() || level.len() > 24 {
            continue;
        }
        if !level
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
        {
            continue;
        }
        if !levels.iter().any(|kept| kept == &level) {
            levels.push(level);
        }
    }
    (!levels.is_empty()).then_some(levels)
}

/// The context window a card publishes, under any of the names providers use for
/// it. `None` when it says nothing usable, never a guess: the build's own number
/// is a better answer than an invented one.
///
/// `context_window` is Hook's own catalogue (`server/deepseek.mjs`); the rest are
/// what OpenAI-compatible gateways publish.
pub fn stated_context(card: &serde_json::Value) -> Option<u64> {
    for name in [
        "context_window",
        "context_length",
        "max_context_tokens",
        "max_input_tokens",
    ] {
        if let Some(value) = window_value(card.get(name)) {
            return Some(value);
        }
    }
    // OpenRouter nests it under `top_provider`.
    card.get("top_provider")
        .and_then(|provider| provider.get("context_length"))
        .and_then(|value| window_value(Some(value)))
}

fn window_value(value: Option<&serde_json::Value>) -> Option<u64> {
    match value? {
        serde_json::Value::Number(number) => {
            let tokens = number
                .as_u64()
                .or_else(|| number.as_f64().map(|value| value as u64))?;
            (tokens > 0).then_some(tokens)
        }
        serde_json::Value::String(text) => text
            .trim()
            .parse::<u64>()
            .ok()
            .filter(|tokens| *tokens > 0),
        _ => None,
    }
}

/// One model at one endpoint: what a capability answer belongs to.
///
/// The host is part of it because the same model name behind two gateways is
/// two different answers, and the model is part of it because a conversation on
/// a vision model and one on a text-only model are served by the same process.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ModelKey {
    pub host: String,
    pub model: String,
}

impl ModelKey {
    /// The key for the model a resolved request would use.
    pub fn of(cfg: &HarnessConfig) -> Self {
        Self {
            host: cfg.provider.host(),
            model: cfg.model.name.clone(),
        }
    }

    /// The key for one card of an endpoint, which is a model a chat may name
    /// later even if no request has used it yet.
    pub fn at(host: &str, model: &str) -> Self {
        Self {
            host: host.to_string(),
            model: model.to_string(),
        }
    }
}

/// What each model's `/models` card said, remembered per endpoint and model.
///
/// This used to be one flag for the whole process, and that was the bug: a
/// reply on a vision model and one on a text-only model share this process, and
/// Hook may be talking to its own catalogue and to a personal endpoint at the
/// same time. Whichever endpoint was read last answered for every conversation,
/// so a picture was withheld from a model that could see it — or, after saving a
/// personal endpoint, sent to one that could not.
///
/// It holds two answers now, for the same reason. Whether the model reads pictures
/// has three values, not two: yes, no, and *nobody said* — and the last one sends,
/// because a silence from `/models` is not a claim that the model is blind. The
/// context window is the other: a build's `[coding] context_window` is a copy of a
/// number that belongs to the model, and a chat can be switched to another one.
#[derive(Debug, Default)]
pub struct ModelCards {
    inner: std::sync::Mutex<Book>,
}

#[derive(Debug, Default)]
struct Book {
    /// What the card said about pictures.
    known: std::collections::HashMap<ModelKey, bool>,
    /// The window each card published, in tokens.
    windows: std::collections::HashMap<ModelKey, u64>,
    /// The endpoint refused image parts anyway. A card can promise more than the
    /// endpoint delivers, and an endpoint that refuses once will keep refusing.
    refused: std::collections::HashSet<ModelKey>,
}

impl ModelCards {
    /// Remember what a card said. A card that says the model sees pictures also
    /// clears an earlier refusal: an endpoint that refused a picture for its own
    /// reasons, or that changed since, gets another try.
    pub fn record(&self, key: ModelKey, vision: bool, context: Option<u64>) {
        let mut book = self.lock();
        book.known.insert(key.clone(), vision);
        if let Some(window) = context {
            book.windows.insert(key.clone(), window);
        }
        if vision {
            book.refused.remove(&key);
        }
    }

    /// The endpoint refused a picture its card said the model could read.
    pub fn refuse(&self, key: ModelKey) {
        self.lock().refused.insert(key);
    }

    /// Whether this model can be handed a picture.
    ///
    /// A card that says "text" is a no and is obeyed. A card that says nothing is
    /// not a no: most endpoints that publish nothing still serve models that read
    /// pictures, and withholding them means a vision model behind such an endpoint
    /// never receives one — which is what OpenAI's, Anthropic's and Gemini's
    /// `/models` look like from here. Unknown therefore sends, and the turn
    /// repairs itself if the endpoint disagrees: a refusal is remembered per model
    /// (`refuse`) and the same turn is retried without the pictures.
    pub fn sees(&self, key: &ModelKey) -> bool {
        let book = self.lock();
        !book.refused.contains(key) && book.known.get(key).copied().unwrap_or(true)
    }

    /// The context window this model's card published, if it published one.
    pub fn window(&self, key: &ModelKey) -> Option<u64> {
        self.lock().windows.get(key).copied()
    }

    /// What every card of one endpoint says, read in one request.
    ///
    /// A card that says nothing about pictures is not recorded as saying "no" —
    /// that is the whole point of `sees` — but its window is still worth keeping,
    /// which is why the list carries every card with an id.
    pub fn record_cards(&self, host: &str, cards: Vec<Card>) {
        let mut book = self.lock();
        for card in cards {
            let key = ModelKey::at(host, &card.id);
            if let Some(vision) = card.vision {
                book.known.insert(key.clone(), vision);
                if vision {
                    book.refused.remove(&key);
                }
            }
            if let Some(window) = card.context {
                book.windows.insert(key, window);
            }
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Book> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Ask one endpoint for its `/models` cards. Never fails: a provider without a
/// usable `/models` answers `None`, and what is already known stays in place.
async fn fetch_cards(cfg: &HarnessConfig, token: &str, byok: bool) -> Option<Vec<Card>> {
    if token.trim().is_empty() {
        return None;
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(12))
        .build()
        .ok()?;
    let mut request = client
        .get(cfg.provider.models_endpoint())
        .header(reqwest::header::ACCEPT, "application/json")
        .bearer_auth(token);
    if !byok {
        request = request
            .header("X-Hook-Client", "hook-desktop")
            .header("X-Hook-Surface", "chat");
        for (name, value) in &cfg.provider.headers {
            request = request.header(name, value);
        }
    }
    let response = request.send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body = response.json::<serde_json::Value>().await.ok()?;
    let list = body
        .get("data")
        .or_else(|| body.get("models"))?
        .as_array()?;
    // Every card with an id is kept, not only the ones that say something about
    // pictures: a card that is silent about images can still publish the window
    // this model has. Silence about either is `None`, never a made-up answer.
    Some(
        list.iter()
            .filter_map(Card::from_json)
            .collect(),
    )
}

/// Ask the provider what the resolved model can do.
///
/// Hook's own service sells a catalogue, so it is asked for the card of this one
/// model (`?model=`); a personal endpoint has no such route and its list is
/// matched here. Never fails: a provider without a usable `/models` simply
/// reports nothing, and pictures are then described in text instead of being
/// sent as image parts.
pub async fn fetch_capabilities(cfg: &HarnessConfig, token: &str, byok: bool) -> Capabilities {
    if !byok {
        // The catalogue route answers the card of one model, and answering *that*
        // model is the whole point: the build's own model name is not a card id
        // there, which is why matching it in the list found nothing.
        //
        // One card is an answer about one model. More than one means the service
        // ignored `?model=` — a deployment running an older Hook — and a list is
        // not an answer about this model, so it is matched by name below instead.
        // Taking the first card there gave every model the first model's eyes.
        if let Some(cards) = fetch_cards_at(cfg, token, byok, Some(&cfg.model.name)).await {
            if cards.len() == 1 {
                if let Some(card) = cards.into_iter().next() {
                    return Capabilities {
                        known: true,
                        // A card that says nothing is not a "no": see `sees`.
                        vision: card.vision.unwrap_or(true),
                        model: Some(card.id),
                        context: card.context,
                    };
                }
            }
        }
    }
    let cards = match fetch_cards(cfg, token, byok).await {
        Some(cards) => cards,
        None => return Capabilities::default(),
    };
    match find_card(&cards, &cfg.model.name) {
        Some(card) => Capabilities {
            known: true,
            vision: card.vision.unwrap_or(true),
            model: None,
            context: card.context,
        },
        None => Capabilities::default(),
    }
}

/// The thinking levels this model's card publishes, when it publishes any.
///
/// `None` is an answer, not a failure: the picker then offers the names every
/// thinking model here understands, and a level the endpoint rejects is no worse
/// than a level no endpoint ever named. The lookup mirrors [`fetch_capabilities`]
/// — one model asked for by name first, then the list matched — so the control
/// offers the same card the turn's request is built against.
pub async fn thinking_levels(
    cfg: &HarnessConfig,
    token: &str,
    byok: bool,
) -> Option<Vec<String>> {
    if !byok {
        if let Some(cards) = fetch_cards_at(cfg, token, byok, Some(&cfg.model.name)).await {
            if cards.len() == 1 {
                return cards.into_iter().next().and_then(|card| card.thinking);
            }
        }
    }
    let cards = fetch_cards(cfg, token, byok).await?;
    find_card(&cards, &cfg.model.name).and_then(|card| card.thinking.clone())
}

/// The card list for one named model, when the endpoint can answer that.
async fn fetch_cards_at(
    cfg: &HarnessConfig,
    token: &str,
    byok: bool,
    model: Option<&str>,
) -> Option<Vec<Card>> {
    let name = model.map(str::trim).filter(|value| !value.is_empty())?;
    let mut request = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(12))
        .build()
        .ok()?
        .get(format!(
            "{}?model={}",
            cfg.provider.models_endpoint(),
            encode_query(name)
        ))
        .header(reqwest::header::ACCEPT, "application/json")
        .bearer_auth(token);
    if !byok {
        request = request
            .header("X-Hook-Client", "hook-desktop")
            .header("X-Hook-Surface", "chat");
        for (name, value) in &cfg.provider.headers {
            request = request.header(name, value);
        }
    }
    let response = request.send().await.ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body = response.json::<serde_json::Value>().await.ok()?;
    let list = body
        .get("data")
        .or_else(|| body.get("models"))?
        .as_array()?;
    let cards: Vec<Card> = list.iter().filter_map(Card::from_json).collect();
    if cards.is_empty() {
        None
    } else {
        Some(cards)
    }
}

/// One character of a query value that must be escaped. A model ref is letters,
/// digits, `-`, `.`, `_` and one `/`, so this only ever catches a surprise.
fn encode_query(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '.' | '_' | '~' | '/') {
            out.push(ch);
        } else {
            let mut buf = [0u8; 4];
            for byte in ch.encode_utf8(&mut buf).as_bytes() {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    out
}

/// Which card in an endpoint's list belongs to our model: the one named like it,
/// or — when the endpoint serves exactly one model — that one.
fn find_card<'a>(cards: &'a [Card], name: &str) -> Option<&'a Card> {
    if let Some(card) = cards
        .iter()
        .find(|card| card.id.eq_ignore_ascii_case(name))
    {
        return Some(card);
    }
    // One model listed and none of them named like ours: it is still the only
    // thing the endpoint serves.
    if cards.len() == 1 {
        return cards.first();
    }
    None
}

/// A value that names image input: `"image"`, or a mime type the way OpenCode's
/// gateways list it (`"image/png"`). Matching only the bare word reported every
/// OpenCode model as text-only, so a picture was withheld from a model that
/// reads them.
fn names_image(entry: &serde_json::Value) -> bool {
    entry
        .as_str()
        .map(|value| {
            let value = value.trim();
            value.eq_ignore_ascii_case("image")
                || value
                    .get(..6)
                    .map(|head| head.eq_ignore_ascii_case("image/"))
                    .unwrap_or(false)
        })
        .unwrap_or(false)
}

fn lists_image(value: &serde_json::Value) -> bool {
    value
        .as_array()
        .map(|items| items.iter().any(names_image))
        .unwrap_or(false)
}

fn is_true(value: &serde_json::Value) -> bool {
    value.as_bool().unwrap_or(false)
}

/// Whether the card lists the input modalities it accepts at all.
fn lists_modalities(card: &serde_json::Value) -> bool {
    [
        &card["input_modalities"],
        &card["modalities"]["input"],
        &card["capabilities"]["input"],
        &card["capabilities"]["input_modalities"],
        &card["architecture"]["input_modalities"],
    ]
    .iter()
    .any(|list| list.as_array().map(|items| !items.is_empty()).unwrap_or(false))
        || card["architecture"]["modality"]
            .as_str()
            .map(|text| !text.trim().is_empty())
            .unwrap_or(false)
}

/// The card's boolean capability flag, when it states one.
fn vision_flag(card: &serde_json::Value) -> Option<bool> {
    for container in [Some(card), card.get("capabilities")].into_iter().flatten() {
        for name in ["vision", "image_input", "supports_vision"] {
            if let Some(value) = container.get(name).and_then(|flag| flag.as_bool()) {
                return Some(value);
            }
        }
    }
    None
}

/// What a card says about pictures, or `None` when it says nothing at all.
///
/// Three answers, not two, and the third one matters: most of the endpoints that
/// say nothing — OpenAI's, Anthropic's and Gemini's `/models` among them — still
/// serve models that read pictures. Recording that silence as "text only" is how
/// a vision model behind such an endpoint would never receive one.
pub fn stated_vision(card: &serde_json::Value) -> Option<bool> {
    if lists_modalities(card) {
        return Some(supports_vision(card));
    }
    vision_flag(card)
}

/// Best effort across the shapes providers actually use:
/// - `input_modalities: ["text", "image"]` (DeepSeek, newer OpenAI-compatible)
/// - `architecture.input_modalities` / `architecture.modality` (OpenRouter)
/// - `modalities.input` (some gateways)
/// - `capabilities.vision`, `vision`, `supports_vision` boolean flags
pub fn supports_vision(card: &serde_json::Value) -> bool {
    if lists_image(&card["input_modalities"])
        || lists_image(&card["architecture"]["input_modalities"])
        || lists_image(&card["modalities"]["input"])
    {
        return true;
    }
    if card["architecture"]["modality"]
        .as_str()
        .map(|m| m.to_ascii_lowercase().contains("image"))
        .unwrap_or(false)
    {
        return true;
    }
    is_true(&card["capabilities"]["vision"])
        || is_true(&card["capabilities"]["image_input"])
        || is_true(&card["vision"])
        || is_true(&card["supports_vision"])
}

// ── where a request goes ────────────────────────────────────────

/// One turn's destination: Hook's own service, or the endpoint the user
/// entered in this product's Settings.
///
/// A personal endpoint is never metered or billed by Hook, carries none of
/// Hook's headers, and uses the model the user picked. It also unlocks coding
/// agents on the free plan — so the account checks in `commands.rs` have to
/// agree with this resolution, not the other way round.
pub struct ProviderTarget {
    pub cfg: HarnessConfig,
    pub token: String,
    pub byok: bool,
}

impl ProviderTarget {
    pub fn resolve(
        cfg: &HarnessConfig,
        custom: Option<&crate::settings::CustomProvider>,
        account_token: Option<String>,
    ) -> Result<Self, String> {
        let providers: Vec<crate::settings::CustomProvider> = custom.cloned().into_iter().collect();
        Self::resolve_for(cfg, &providers, account_token, None)
    }

    /// Where one turn goes, given the model it named.
    ///
    /// A chat (or the computer, when the chat names nothing) carries a
    /// `provider/model` ref:
    ///
    /// - `groq/llama-3.3-70b` — one of the user's **own** endpoints, reached
    ///   directly with their key. Hook never sees the request and never bills
    ///   it;
    /// - `deepseek/deepseek-flash` — Hook's service, which routes the ref to
    ///   whichever gateway serves it and charges it against credits;
    /// - nothing at all — what every chat written before the picker says: the
    ///   first personal endpoint if there is one (this is the behaviour BYOK
    ///   had before), else Hook's default model.
    ///
    /// A ref naming a provider this computer does not have is refused rather
    /// than quietly answered by something else.
    pub fn resolve_for(
        cfg: &HarnessConfig,
        providers: &[crate::settings::CustomProvider],
        account_token: Option<String>,
        model: Option<&str>,
    ) -> Result<Self, String> {
        let wanted = model.map(str::trim).filter(|value| !value.is_empty());
        if let Some(value) = wanted {
            if let Some((id, rest)) = value.split_once('/') {
                if let Some(custom) = providers
                    .iter()
                    .find(|entry| entry.slug().eq_ignore_ascii_case(id.trim()))
                {
                    return Ok(Self {
                        cfg: custom_config(cfg, custom, rest),
                        token: custom.api_key.trim().to_string(),
                        byok: true,
                    });
                }
            }
        }
        // No model named: the personal endpoint is still the default, because
        // that is what somebody who set one is paying for.
        if wanted.is_none() {
            if let Some(custom) = providers.iter().find(|entry| entry.is_complete()) {
                return Ok(Self {
                    cfg: custom_config(cfg, custom, &custom.model),
                    token: custom.api_key.trim().to_string(),
                    byok: true,
                });
            }
        }
        match account_token.filter(|token| !token.trim().is_empty()) {
            Some(token) => {
                let mut cfg = cfg.clone();
                if let Some(value) = wanted {
                    // Hook's proxy routes this ref; the build's own model name
                    // is only the default it answers when nothing is named.
                    cfg.model.name = value.to_string();
                }
                Ok(Self {
                    cfg,
                    token,
                    byok: false,
                })
            }
            None if wanted.is_some() => Err(
                "That model is not one of your providers on this computer, and Hook's own models need an account. Sign in, or add the provider in Settings."
                    .into(),
            ),
            None => Err(
                "Add a model provider in Settings to start chatting. Hook's own models come with an account."
                    .into(),
            ),
        }
    }
}

/// The root of a user-entered endpoint. People paste the whole
/// `/chat/completions` URL, or the `/models` URL they just tested; both mean the
/// same base.
fn custom_root(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    for suffix in ["/chat/completions", "/completions", "/models"] {
        if let Some(base) = trimmed.strip_suffix(suffix) {
            return base.trim_end_matches('/').to_string();
        }
    }
    trimmed.to_string()
}

/// Where to ask a personal endpoint which models it has.
pub fn custom_models_endpoint(base_url: &str) -> String {
    format!("{}/models", custom_root(base_url))
}

/// A copy of the build config pointing at the user's endpoint.
///
/// The build's thinking level is dropped: it belongs to the model it was
/// written for, and a request carrying `reasoning_effort` to an endpoint that
/// has never heard of it is usually a 400. Tools stay on — they are the OpenAI
/// function-calling shape every compatible endpoint speaks.
///
/// Reasoning **echo** stays `auto` whatever the build says. The field is only
/// added to a message that already carries reasoning, which means the endpoint
/// that streamed it wrote it; leaving it off made a long tool-calling turn
/// re-derive its plan from the transcript on every round.
fn custom_config(
    base: &HarnessConfig,
    custom: &crate::settings::CustomProvider,
    model: &str,
) -> HarnessConfig {
    let mut cfg = base.clone();
    cfg.provider.base_url = custom_root(&custom.base_url);
    cfg.provider.path = Some("/chat/completions".into());
    cfg.provider.api_key = String::new();
    cfg.provider.headers.clear();
    cfg.provider.extra.clear();
    cfg.provider.stream_usage = false;
    cfg.provider.reasoning_param = None;
    cfg.provider.reasoning_echo = Some("auto".into());
    cfg.model = crate::config::ModelConfig {
        name: model.trim().to_string(),
        thinking: None,
        temperature: None,
        max_tokens: base.model.max_tokens,
    };
    // The agent uses the user's model, not the one this build was compiled to
    // drive.
    cfg
}

/// Read the model list the user's endpoint advertises.
///
/// Never fatal: an endpoint without `/models` is exactly why the window also
/// accepts a typed model name. The error says what happened without ever
/// including the key.
pub async fn fetch_models(base_url: &str, api_key: &str) -> Result<Vec<String>, String> {
    if api_key.trim().is_empty() {
        return Err("Enter the API key first.".into());
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("Could not prepare the request: {e}"))?;
    let response = client
        .get(custom_models_endpoint(base_url))
        .header(reqwest::header::ACCEPT, "application/json")
        .bearer_auth(api_key.trim())
        .send()
        .await
        .map_err(|e| format!("Could not reach that endpoint: {e}"))?;
    let status = response.status();
    let raw = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "The endpoint answered {status}. Type the model name instead."
        ));
    }
    let body: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|_| "The model list is not JSON. Type the model name instead.".to_string())?;
    let list = body
        .get("data")
        .or_else(|| body.get("models"))
        .and_then(|value| value.as_array())
        .ok_or_else(|| "The endpoint returned no model list. Type the model name instead.".to_string())?;
    let mut names: Vec<String> = list
        .iter()
        .filter_map(|entry| {
            entry
                .get("id")
                .or_else(|| entry.get("name"))
                .and_then(|value| value.as_str())
        })
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.len() <= 200)
        .map(str::to_string)
        .collect();
    names.sort();
    names.dedup();
    names.truncate(500);
    Ok(names)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{HarnessConfig, ModelConfig, ProviderConfig};

    fn mock_config() -> HarnessConfig {
        HarnessConfig {
            engine: crate::config::EngineSettings::default(),
            provider: ProviderConfig {
                base_url: "http://127.0.0.1:8787/v1".to_string(),
                api_key: "test-key".to_string(),
                path: None,
                reasoning_param: None,
                stream_usage: true,
                tools: true,
                max_images: 3,
                reasoning_echo: None,
                headers: Default::default(),
                extra: Default::default(),
            },
            model: ModelConfig {
                name: "hook-mock-1".to_string(),
                thinking: Some("medium".to_string()),
                temperature: None,
                max_tokens: None,
            },
            auth: Default::default(),
            coding: Default::default(),
            agent: Default::default(),
            compact: Default::default(),
            memory: Default::default(),
            update: Default::default(),
            image: Default::default(),
        }
    }

    fn messages() -> Vec<serde_json::Value> {
        vec![serde_json::json!({ "role": "user", "content": "hello" })]
    }

    #[test]
    fn vision_comes_from_the_model_card() {
        assert!(supports_vision(&serde_json::json!({
            "id": "deepseek-flash",
            "input_modalities": ["text", "image"],
        })));
        assert!(supports_vision(&serde_json::json!({
            "id": "x",
            "architecture": {"input_modalities": ["image", "text"]},
        })));
        assert!(supports_vision(&serde_json::json!({
            "id": "x",
            "architecture": {"modality": "text+image->text"},
        })));
        assert!(supports_vision(&serde_json::json!({
            "id": "x",
            "capabilities": {"vision": true},
        })));
        assert!(!supports_vision(&serde_json::json!({
            "id": "x",
            "input_modalities": ["text"],
        })));
        assert!(!supports_vision(&serde_json::json!({"id": "x"})));
    }

    /// OpenCode's gateways list the mime types a model accepts, not the word
    /// "image": `["text", "image/png", "image/jpeg"]`. Reading only the bare word
    /// made every one of their models look text-only.
    /// The three answers, seen from a card: yes, no, and *nobody said*. The last
    /// one must never be recorded as "text only" — that is what stopped a vision
    /// model behind OpenAI's or Anthropic's `/models` from receiving a picture.
    #[test]
    fn a_card_that_says_nothing_is_not_a_card_that_says_no() {
        assert_eq!(stated_vision(&serde_json::json!({"id": "gpt-4o"})), None);
        assert_eq!(
            stated_vision(&serde_json::json!({"id": "x", "object": "model", "owned_by": "openai"})),
            None
        );
        assert_eq!(
            stated_vision(&serde_json::json!({"id": "x", "input_modalities": ["text"]})),
            Some(false)
        );
        assert_eq!(
            stated_vision(&serde_json::json!({"id": "x", "input_modalities": ["text", "image"]})),
            Some(true)
        );
        assert_eq!(
            stated_vision(&serde_json::json!({"id": "x", "capabilities": {"vision": false}})),
            Some(false)
        );
        assert_eq!(
            stated_vision(&serde_json::json!({"id": "x", "architecture": {"modality": "text->text"}})),
            Some(false)
        );
    }

    #[test]
    fn mime_types_count_as_image_input() {
        assert!(supports_vision(&serde_json::json!({
            "id": "deepseek-v4.1-flash",
            "modalities": {"input": ["text", "image/jpeg", "image/png"], "output": ["text"]},
        })));
        assert!(!supports_vision(&serde_json::json!({
            "id": "deepseek-v4-pro",
            "modalities": {"input": ["text"], "output": ["text"]},
        })));
        // `image` alone, and a mixed case, still count.
        assert!(supports_vision(&serde_json::json!({
            "id": "x",
            "modalities": {"input": ["IMAGE/GIF"]},
        })));
    }

    fn card(id: &str, vision: Option<bool>, context: Option<u64>) -> Card {
        Card {
            id: id.to_string(),
            vision,
            context,
            thinking: None,
        }
    }

    #[test]
    fn the_card_is_matched_by_name_even_with_different_case() {
        let cards = vec![
            card("other-model", Some(false), None),
            card("DeepSeek-Flash", Some(true), None),
        ];
        assert_eq!(
            find_card(&cards, "deepseek-flash").map(|card| card.vision),
            Some(Some(true))
        );
        assert_eq!(find_card(&cards, "missing").map(|card| card.id.as_str()), None);
    }

    #[test]
    fn one_card_answers_for_an_endpoint_that_lists_nothing_else() {
        // A gateway that serves one model and names it something else is still
        // answering for ours; two cards and no name match is not an answer.
        let single = vec![card("their-name", Some(true), Some(200_000))];
        let found = find_card(&single, "our-name").expect("the only card");
        assert_eq!(found.vision, Some(true));
        assert_eq!(found.context, Some(200_000));
        assert!(find_card(&[], "our-name").is_none());
    }

    /// The window is the model's, under whichever name its endpoint gives it. A
    /// card that says nothing about a window is `None`, never an invented number:
    /// the build's own fallback is a better answer than a guess.
    #[test]
    fn the_window_is_read_from_the_card_under_the_names_providers_use() {
        assert_eq!(
            stated_context(&serde_json::json!({ "id": "x", "context_window": 1_000_000 })),
            Some(1_000_000)
        );
        assert_eq!(
            stated_context(&serde_json::json!({ "id": "x", "context_length": 131_072 })),
            Some(131_072)
        );
        assert_eq!(
            stated_context(&serde_json::json!({
                "id": "x",
                "top_provider": { "context_length": 200_000 }
            })),
            Some(200_000)
        );
        // A number written as text, and one written as a float, both count.
        assert_eq!(
            stated_context(&serde_json::json!({ "id": "x", "context_length": "32768" })),
            Some(32_768)
        );
        assert_eq!(
            stated_context(&serde_json::json!({ "id": "x", "context_length": 128000.0f64 })),
            Some(128_000)
        );
        // Nothing usable: absent, zero, a word, or the nested key missing.
        assert_eq!(stated_context(&serde_json::json!({ "id": "x" })), None);
        assert_eq!(
            stated_context(&serde_json::json!({ "id": "x", "context_length": 0 })),
            None
        );
        assert_eq!(
            stated_context(&serde_json::json!({ "id": "x", "context_window": "many" })),
            None
        );
        assert_eq!(
            stated_context(&serde_json::json!({ "id": "x", "top_provider": {} })),
            None
        );
    }

    /// Thinking levels are only what the card actually names, in the order it
    /// names them. A boolean `thinking: true` says the model thinks, not what to
    /// call its levels, and junk is dropped rather than offered to a person.
    #[test]
    fn thinking_levels_are_read_from_the_card_and_normalised() {
        assert_eq!(
            stated_thinking(&serde_json::json!({
                "id": "x",
                "thinking_levels": ["none", "Low", "high", "high"]
            })),
            Some(vec!["none".into(), "low".into(), "high".into()])
        );
        assert_eq!(
            stated_thinking(&serde_json::json!({
                "id": "x",
                "supported_reasoning_efforts": ["minimal", "max"]
            })),
            Some(vec!["minimal".into(), "max".into()])
        );
        // Silence is not an empty list: the app offers its own names then.
        assert_eq!(stated_thinking(&serde_json::json!({ "id": "x" })), None);
        assert_eq!(
            stated_thinking(&serde_json::json!({ "id": "x", "thinking": true })),
            None
        );
        assert_eq!(
            stated_thinking(&serde_json::json!({ "id": "x", "thinking_levels": [] })),
            None
        );
        // A level is one word; a sentence or a symbol is not a level.
        assert_eq!(
            stated_thinking(&serde_json::json!({
                "id": "x",
                "thinking_levels": ["very high", "low!", "  "]
            })),
            None
        );
        assert_eq!(
            Card::from_json(&serde_json::json!({
                "id": "x",
                "thinking_levels": ["low", "max"]
            }))
            .and_then(|card| card.thinking),
            Some(vec!["low".into(), "max".into()])
        );
    }

    /// A card that publishes a window but says nothing about pictures is still a
    /// card: its window is kept, and its silence does not turn into a "no".
    #[test]
    fn a_card_that_is_silent_about_images_still_gives_its_window() {
        let book = ModelCards::default();
        book.record_cards(
            "api.openai.com",
            vec![card("gpt-4.1", None, Some(1_000_000))],
        );
        let key = ModelKey::at("api.openai.com", "gpt-4.1");
        assert_eq!(book.window(&key), Some(1_000_000));
        assert!(book.sees(&key), "silence is not a no");
        // A card that says nothing at all is a window we do not have.
        assert_eq!(book.window(&ModelKey::at("api.openai.com", "other")), None);
    }

    #[test]
    fn vision_is_one_answer_per_endpoint_and_model() {
        // The bug this replaces: one flag for the process, so a personal
        // endpoint that could see pictures made Hook's text model look like it
        // could too, and the other way round.
        let book = ModelCards::default();
        let hook = ModelKey::at("hookcode.io", "deepseek/deepseek-v4.1-flash");
        let own = ModelKey::at("127.0.0.1", "fake-text");

        book.record(hook.clone(), true, None);
        book.record(own.clone(), false, None);
        assert!(book.sees(&hook));
        assert!(!book.sees(&own));
    }

    /// Three answers, not two. A card that says "text" is obeyed; a card that says
    /// nothing is not a claim of blindness. OpenAI's, Anthropic's and Gemini's
    /// `/models` publish no modalities at all, and refusing there meant a vision
    /// model behind one of them never received a picture.
    #[test]
    fn a_silent_card_does_not_make_a_model_blind() {
        let book = ModelCards::default();
        let unknown = ModelKey::at("api.openai.com", "gpt-4o");
        assert!(book.sees(&unknown), "nobody said, so try it");

        // A neighbour's answer is not this model's answer — but silence still is.
        book.record_cards("api.openai.com", vec![card("gpt-4.1", Some(false), None)]);
        assert!(!book.sees(&ModelKey::at("api.openai.com", "gpt-4.1")));
        assert!(book.sees(&unknown));

        // And a refusal is still a hard no, whoever is silent.
        book.refuse(unknown.clone());
        assert!(!book.sees(&unknown));
    }

    #[test]
    fn a_refused_picture_sticks_until_a_card_says_otherwise() {
        let book = ModelCards::default();
        let key = ModelKey::at("hookcode.io", "deepseek/deepseek-v4-pro");
        book.record(key.clone(), true, None);
        assert!(book.sees(&key));

        // The endpoint rejected image parts despite the card.
        book.refuse(key.clone());
        assert!(!book.sees(&key));

        // A card that still promises vision is what gives it another try.
        book.record(key.clone(), true, None);
        assert!(book.sees(&key));
    }

    /// A `/models` endpoint with a catalogue behind it: the list holds every
    /// model, and `?model=` holds the one asked for. Hand-written so the test
    /// needs no HTTP framework, and because the query string is the thing under
    /// test — the bug was asking for the list and then matching the build's own
    /// model name against it, which no catalogue id ever equals.
    fn models_server(requests: usize) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{BufRead, BufReader, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = std::thread::spawn(move || {
            for stream in listener.incoming().take(requests) {
                let Ok(mut stream) = stream else { continue };
                let Ok(snapshot) = stream.try_clone() else { continue };
                let mut reader = BufReader::new(snapshot);
                let mut request = String::new();
                let _ = reader.read_line(&mut request);
                // Drain the headers; a GET has no body.
                loop {
                    let mut header = String::new();
                    match reader.read_line(&mut header) {
                        Ok(0) | Err(_) => break,
                        Ok(_) if header == "\r\n" => break,
                        Ok(_) => continue,
                    }
                }
                let body = if request.contains("model=opencode/glm-5") {
                    serde_json::json!({"object":"list","data":[
                        {"id":"opencode/glm-5","input_modalities":["text"]}
                    ]})
                } else if request.contains("model=") {
                    // Whatever was asked for by the default name is the model a
                    // request that names nothing is served by.
                    serde_json::json!({"object":"list","data":[
                        {"id":"deepseek/deepseek-v4-pro","input_modalities":["text","image"]}
                    ]})
                } else {
                    serde_json::json!({"object":"list","data":[
                        {"id":"deepseek/deepseek-v4-pro","input_modalities":["text","image"]},
                        {"id":"opencode/glm-5","input_modalities":["text"]}
                    ]})
                }
                .to_string();
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/v1"), server)
    }

    /// A `/models` endpoint that ignores `?model=` and answers the whole
    /// catalogue anyway — a deployment running an older Hook than the app. A list
    /// is not an answer about one model, so the app must match by name instead of
    /// taking the first card, or every model inherits the first model's eyes.
    fn models_server_ignoring_the_model_query(
        requests: usize,
    ) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{BufRead, BufReader, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = std::thread::spawn(move || {
            for stream in listener.incoming().take(requests) {
                let Ok(mut stream) = stream else { continue };
                let Ok(snapshot) = stream.try_clone() else { continue };
                let mut reader = BufReader::new(snapshot);
                let mut request = String::new();
                let _ = reader.read_line(&mut request);
                loop {
                    let mut header = String::new();
                    match reader.read_line(&mut header) {
                        Ok(0) | Err(_) => break,
                        Ok(_) if header == "\r\n" => break,
                        Ok(_) => continue,
                    }
                }
                let body = serde_json::json!({"object":"list","data":[
                    {"id":"deepseek/deepseek-v4-pro","input_modalities":["text","image"]},
                    {"id":"opencode/glm-5","input_modalities":["text"]}
                ]})
                .to_string();
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}/v1"), server)
    }

    #[tokio::test]
    async fn an_older_service_that_ignores_the_query_is_matched_by_name() {
        let (base_url, server) = models_server_ignoring_the_model_query(2);
        let mut cfg = mock_config();
        cfg.provider.base_url = base_url;

        // `?model=opencode/glm-5` answers the whole catalogue; the first card can
        // see pictures and glm-5 cannot.
        cfg.model.name = "opencode/glm-5".into();
        let caps = fetch_capabilities(&cfg, "test-token", false).await;
        assert!(caps.known);
        assert!(!caps.vision, "matched by name, not by position");

        // And a model the list does not name is unknown, not the first card.
        cfg.model.name = "deepseek/missing".into();
        let caps = fetch_capabilities(&cfg, "test-token", false).await;
        assert!(!caps.known);
        server.join().expect("server thread");
    }

    #[tokio::test]
    async fn the_card_is_asked_for_by_the_model_that_will_be_used() {
        // The regression: with a catalogue the build's own model name is not a
        // card id, so the answer came back unknown and every picture was
        // withheld from every model — including the ones that read them.
        let (base_url, server) = models_server(3);
        let mut cfg = mock_config();
        cfg.provider.base_url = base_url;

        cfg.model.name = "hook".into();
        let caps = fetch_capabilities(&cfg, "test-token", false).await;
        assert!(caps.known, "the service answered for its own model");
        assert!(caps.vision, "the deployment's own model can see pictures");
        assert_eq!(
            caps.model.as_deref(),
            Some("deepseek/deepseek-v4-pro"),
            "the service named the model `hook` resolves to"
        );

        cfg.model.name = "opencode/glm-5".into();
        let caps = fetch_capabilities(&cfg, "test-token", false).await;
        assert!(caps.known, "the same catalogue, one model named");
        assert!(!caps.vision, "a text-only model in the same catalogue");

        let cards = fetch_cards(&cfg, "test-token", false)
            .await
            .expect("the whole catalogue");
        assert_eq!(cards.len(), 2);
        server.join().expect("server thread");
    }

    #[test]
    fn a_card_list_is_recorded_for_the_endpoint_it_came_from() {
        let book = ModelCards::default();
        book.record_cards(
            "hookcode.io",
            vec![
                card("deepseek/deepseek-v4.1-flash", Some(true), Some(1_000_000)),
                card("opencode/glm-5", Some(false), None),
            ],
        );
        // The window came along with the eyes, per model.
        assert_eq!(
            book.window(&ModelKey::at("hookcode.io", "deepseek/deepseek-v4.1-flash")),
            Some(1_000_000)
        );
        assert_eq!(
            book.window(&ModelKey::at("hookcode.io", "opencode/glm-5")),
            None
        );
        assert!(book.sees(&ModelKey::at("hookcode.io", "deepseek/deepseek-v4.1-flash")));
        assert!(!book.sees(&ModelKey::at("hookcode.io", "opencode/glm-5")));
        // Same model name, different gateway: that gateway said nothing, which is
        // its own answer — try it there.
        assert!(book.sees(&ModelKey::at("api.deepseek.com", "deepseek/deepseek-v4.1-flash")));
    }

    #[test]
    fn the_models_url_is_the_chat_url_without_its_path() {
        let mut cfg = mock_config();
        assert_eq!(
            cfg.provider.models_endpoint(),
            "http://127.0.0.1:8787/v1/models"
        );
        cfg.provider.base_url = "https://api.deepseek.com".into();
        cfg.provider.path = None;
        assert_eq!(
            cfg.provider.models_endpoint(),
            "https://api.deepseek.com/models"
        );
    }

    #[test]
    fn endpoint_is_built_from_base_and_path() {
        let cfg = mock_config();
        assert_eq!(
            cfg.provider.endpoint(),
            "http://127.0.0.1:8787/v1/chat/completions"
        );
    }

    #[test]
    fn a_personal_provider_replaces_the_build_endpoint_and_model() {
        let base = mock_config();
        let custom = crate::settings::CustomProvider {
            id: String::new(),
            name: String::new(),
            models: Vec::new(),
            updated_at: 0,
            synced_at: 0,
            base_url: "https://api.example.test/v1/chat/completions".into(),
            api_key: "sk-user-token".into(),
            model: "gpt-4o-mini".into(),
        };
        let target = ProviderTarget::resolve(&base, Some(&custom), None).unwrap();
        assert!(target.byok, "a complete endpoint needs no account token");
        assert_eq!(target.token, "sk-user-token");
        assert_eq!(
            target.cfg.provider.endpoint(),
            "https://api.example.test/v1/chat/completions"
        );
        assert_eq!(target.cfg.model.name, "gpt-4o-mini");
        // The build's thinking level and headers belong to its own model.
        assert_eq!(target.cfg.model.thinking_level(), None);
        // How reasoning is replayed does not: a thinking model still reads its
        // own `reasoning_content` back on the next tool-calling round.
        assert_eq!(
            target.cfg.provider.reasoning_echo(),
            crate::config::ReasoningEcho::Auto
        );
        assert!(target.cfg.provider.headers.is_empty());
        assert!(!target.cfg.provider.stream_usage);
        assert_eq!(target.cfg.model.name, "gpt-4o-mini", "the agent uses the user's model");
        // The model card is fetched from the same root.
        assert_eq!(
            custom_models_endpoint(&custom.base_url),
            "https://api.example.test/v1/models"
        );
        assert_eq!(
            custom_models_endpoint("https://api.example.test/v1/models"),
            "https://api.example.test/v1/models"
        );
    }

    #[test]
    fn a_personal_endpoint_replays_reasoning_even_when_the_build_says_off() {
        let mut base = mock_config();
        base.provider.reasoning_echo = Some("off".into());
        let custom = crate::settings::CustomProvider {
            id: "mine".into(),
            name: "Mine".into(),
            models: vec!["deepseek-v4.1-flash".into()],
            updated_at: 0,
            synced_at: 0,
            base_url: "https://api.example.test/v1".into(),
            api_key: "sk-user-token".into(),
            model: "deepseek-v4.1-flash".into(),
        };
        let target = ProviderTarget::resolve(&base, Some(&custom), None).unwrap();
        assert!(target.byok);
        assert_eq!(
            target.cfg.provider.reasoning_echo(),
            crate::config::ReasoningEcho::Auto,
            "the build's escape hatch does not reach a personal endpoint"
        );
    }

    #[test]
    fn opencode_requests_keep_one_session_per_conversation() {
        let client = reqwest::Client::new();
        let mut cfg = mock_config();
        cfg.provider.base_url = "https://opencode.ai/inference/go/openai/v1".into();
        cfg.provider.headers.insert("X-OpenCode-Session".into(), "old-static-session".into());
        let request = |cfg: &HarnessConfig, chat: &str, message: &str| {
            chat_request(&client, cfg, "provider-key",
                &RequestContext::chat(chat).for_message(Some(message.into())).byok(true),
                &messages(), None).build().unwrap()
        };
        let first = request(&cfg, "conversation-a", "message-1");
        cfg.model.name = "another-model".into();
        let next = request(&cfg, "conversation-a", "message-2");
        let different = request(&cfg, "conversation-b", "message-1");
        let session = &first.headers()["x-opencode-session"];
        assert_eq!(session, request::opencode_session("conversation-a").as_str());
        assert_eq!(session, &next.headers()["x-opencode-session"]);
        assert_ne!(session, &different.headers()["x-opencode-session"]);
        assert_eq!(first.headers().get_all("x-opencode-session").iter().count(), 1);
        assert!(first.headers()["user-agent"].to_str().unwrap().starts_with("Hook/"));
        assert_eq!(first.headers()["authorization"], "Bearer provider-key");
        assert!(!first.headers().keys().any(|name| name.as_str().starts_with("x-hook-")));
    }

    #[test]
    fn without_a_personal_provider_the_account_token_is_used() {
        let base = mock_config();
        assert!(ProviderTarget::resolve(&base, None, None).is_err());
        let target = ProviderTarget::resolve(&base, None, Some("hk_app_token".into())).unwrap();
        assert!(!target.byok);
        assert_eq!(target.token, "hk_app_token");
        assert_eq!(target.cfg.provider.endpoint(), base.provider.endpoint());
        assert_eq!(target.cfg.model.name, base.model.name);

        // A half-filled Settings form is not a provider yet.
        let incomplete = crate::settings::CustomProvider {
            id: String::new(),
            name: String::new(),
            models: Vec::new(),
            updated_at: 0,
            synced_at: 0,
            base_url: "https://api.example.test/v1".into(),
            api_key: String::new(),
            model: "m".into(),
        };
        let fallback =
            ProviderTarget::resolve(&base, Some(&incomplete), Some("hk_app_token".into())).unwrap();
        assert!(!fallback.byok);
    }

    #[test]
    fn body_carries_thinking_level_and_usage_flag() {
        let cfg = mock_config();
        let body = build_body(&cfg, &messages(), None);
        assert_eq!(body["reasoning_effort"], "medium");
        assert_eq!(body["model"], "hook-mock-1");
        assert_eq!(body["stream"], true);
        assert_eq!(body["stream_options"]["include_usage"], true);
    }

    #[test]
    fn thinking_off_is_not_sent() {
        let mut cfg = mock_config();
        cfg.model.thinking = Some("off".to_string());
        let body = build_body(&cfg, &messages(), None);
        assert!(body.get("reasoning_effort").is_none());
    }

    #[test]
    fn sse_frames_split_on_lf_and_crlf() {
        let mut buffer = b"data: a\n\ndata: b\r\n\r\ndata: par".to_vec();
        assert_eq!(take_sse_event(&mut buffer).as_deref(), Some("data: a"));
        assert_eq!(take_sse_event(&mut buffer).as_deref(), Some("data: b"));
        assert_eq!(take_sse_event(&mut buffer), None);
        assert_eq!(buffer, b"data: par");
    }

    #[test]
    fn multi_byte_characters_survive_split_chunks() {
        // "🙂" is 4 bytes; the buffer must not be decoded until a frame is whole.
        let mut buffer: Vec<u8> = b"data: \xf0\x9f\x99".to_vec();
        assert_eq!(take_sse_event(&mut buffer), None);
        buffer.extend_from_slice(b"\x82\n\n");
        let frame = take_sse_event(&mut buffer).unwrap();
        assert!(frame.contains('🙂'), "got {frame:?}");
    }

    // Requires the local mock provider:  pnpm mock
    #[tokio::test]
    #[ignore = "hits the local mock provider on 127.0.0.1:8787"]
    async fn streams_text_from_an_openai_compatible_endpoint() {
        let cfg = mock_config();
        let mut text = String::new();
        let outcome = stream_chat(
            &cfg,
            "test-token",
            &RequestContext::chat("chat_test"),
            &messages(),
            None,
            CancelToken::new(),
            |chunk| {
                if let Chunk::Text(part) = chunk {
                    text.push_str(&part);
                }
            },
        )
        .await
        .expect("stream failed");

        assert!(text.len() > 100, "expected a real reply, got {text:?}");
        assert!(text.contains("One seam") || text.contains("seam"));
        match outcome {
            Outcome::Completed(done) => {
                assert_eq!(done.text, text);
                assert!(done.tool_calls.is_empty());
                assert!(done.usage.map(|u| u.completion_tokens > 0).unwrap_or(false));
            }
            Outcome::Cancelled(_) => panic!("unexpected cancel"),
        }
    }

    #[tokio::test]
    async fn a_connect_failure_is_retried_before_the_turn_is_told_it_failed() {
        let probe = std::net::TcpListener::bind("127.0.0.1:0").expect("a free port");
        let address = probe.local_addr().expect("an address");
        drop(probe);
        let mut cfg = mock_config();
        cfg.provider.base_url = format!("http://{address}/v1");

        let started = std::time::Instant::now();
        let error = match stream_chat(
            &cfg,
            "test-token",
            &RequestContext::chat("chat_test"),
            &messages(),
            None,
            CancelToken::new(),
            |_| {},
        )
        .await
        {
            Err(error) => error,
            Ok(_) => panic!("nothing is listening on the closed port"),
        };
        assert!(error.contains("Could not connect to 127.0.0.1"), "{error}");
        assert!(
            started.elapsed() >= Duration::from_millis(1100),
            "failed connects backed off before retrying: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn cancel_interrupts_before_the_response_headers() {
        // A provider that accepts the request and holds its answer: Stop has
        // to end the wait at once, not when the first byte finally arrives.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("a local listener");
        let address = listener.local_addr().expect("an address");
        std::thread::spawn(move || {
            if let Ok((_stream, _peer)) = listener.accept() {
                std::thread::sleep(Duration::from_secs(5));
            }
        });
        let mut cfg = mock_config();
        cfg.provider.base_url = format!("http://{address}/v1");
        let token = CancelToken::new();
        let handle = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            handle.cancel();
        });
        let started = std::time::Instant::now();
        let outcome = stream_chat(
            &cfg,
            "test-token",
            &RequestContext::chat("chat_test"),
            &messages(),
            None,
            token,
            |_| {},
        )
        .await
        .expect("a cancelled request is not an error");
        assert!(matches!(outcome, Outcome::Cancelled(_)));
        assert!(
            started.elapsed() < Duration::from_millis(1500),
            "Stop waited for the provider's headers: {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    #[ignore = "hits the local mock provider on 127.0.0.1:8787"]
    async fn cancel_interrupts_an_in_flight_stream() {
        let cfg = mock_config();
        let token = CancelToken::new();
        let handle = token.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(400)).await;
            handle.cancel();
        });
        let outcome = stream_chat(
            &cfg,
            "test-token",
            &RequestContext::chat("chat_test"),
            &messages(),
            None,
            token,
            |_| {},
        )
        .await
        .expect("stream failed");
        assert!(matches!(outcome, Outcome::Cancelled(_)));
    }
}

pub async fn refresh_capabilities(state: &Arc<AppState>) {
    // Capabilities belong to a model, not to the process, so every model this
    // product can reach is recorded here — not just the one a request would
    // name today. Each endpoint answers for all of its own models in one
    // request, which is what makes that affordable.
    let token = state.auth.token();

    // Hook's own catalogue. Without `?model=` the service lists every model it
    // sells, so a conversation that names any of them finds its own answer.
    if token.as_deref().map(|t| !t.trim().is_empty()).unwrap_or(false) {
        let token = token.clone().unwrap_or_default();
        if let Ok(hook) = ProviderTarget::resolve_for(&state.cfg, &[], Some(token.clone()), None) {
            let host = hook.cfg.provider.host();
            match fetch_cards(&hook.cfg, &hook.token, hook.byok).await {
                Some(cards) => {
                    eprintln!(
                        "hook: {host} lists {} models: {}",
                        cards.len(),
                        cards
                            .iter()
                            .map(|card| format!(
                                "{}={}{}",
                                card.id,
                                match card.vision {
                                    Some(true) => "images",
                                    Some(false) => "text",
                                    None => "?",
                                },
                                match card.context {
                                    Some(window) => format!(" ({window} tokens)"),
                                    None => String::new(),
                                }
                            ))
                            .collect::<Vec<_>>()
                            .join(" ")
                    );
                    state.cards.record_cards(&host, cards);
                }
                None => eprintln!("hook: {host} did not answer /models"),
            }
            // The name a request carries when it names no model at all: the
            // service's own model, which is what it answers the card of.
            let caps = fetch_capabilities(&hook.cfg, &hook.token, hook.byok).await;
            if caps.known {
                // Under the name a request carries, and under the model the service
                // said that name resolves to — the second is what a chat's own
                // choice will be matched against.
                let key = ModelKey::of(&hook.cfg);
                state.cards.record(key.clone(), caps.vision, caps.context);
                if let Some(model) = caps.model {
                    state
                        .cards
                        .record(ModelKey::at(&host, &model), caps.vision, caps.context);
                }
            }
        }
    }

    // Every personal endpoint, because a conversation that names one talks to
    // it and nothing else tells Hook what that one can see.
    for provider in state.settings.providers() {
        let wanted = provider.ref_for(&provider.model);
        let Ok(target) = ProviderTarget::resolve_for(
            &state.cfg,
            std::slice::from_ref(&provider),
            None,
            Some(&wanted),
        ) else {
            continue;
        };
        let host = target.cfg.provider.host();
        if let Some(cards) = fetch_cards(&target.cfg, &target.token, target.byok).await {
            state.cards.record_cards(&host, cards);
        }
    }
}
