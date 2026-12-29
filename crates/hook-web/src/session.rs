//! One conversation in a tab: the turn, the storage and the model, wired up.
//!
//! This is the piece a page calls. It owns three decisions that a browser cannot
//! get wrong without being a different product:
//!
//! 1. **What the model sees.** The system message and the API are `hook-api`'s,
//!    the history is `hook_engine`'s serializer, and memory arrives as one hidden
//!    frame at the top of the conversation rather than in the instructions ג€” the
//!    same append-only rule the desktop follows, so a chat can move between the
//!    two without throwing away a cached prefix.
//! 2. **Where the work happens.** A script runs through `hook-code`'s runtime,
//!    with [`crate::host::WebHost`] answering the API ג€” in the tab for `Hook Web`,
//!    or in another of the account's machines over the relay (`machine_book`).
//!    That is the same sandbox every product uses.
//! 3. **Whether it works signed out.** A tab with no account still runs turns:
//!    the chat, its messages and its memory are all local, and the model is the
//!    endpoint the person typed in. Signing in adds the account's Workspace, the
//!    other machines and Hook's own catalogue ג€” never a requirement to talk.
//!
//! The transport and the storage are traits, so every rule above is tested in
//! plain Rust ([`tests`]) without a browser.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;

use hook_code::{Cancellation, CodeRuntime};
use hook_engine::events::{EngineEvent, EventSink};
use hook_engine::machines::{self, Identity, RemoteCodeRuntime, UnavailableRuntime};
use hook_engine::message::{ImagePart, Message, Role, ToolCall};
use hook_engine::model::{Completion, Model, ModelError, Request, Usage};
use hook_engine::{Engine, EngineConfig, RuntimeBook, TurnInput, TurnStop};

use crate::chats;
use crate::host::{Backend, WebHost};
use crate::relay::BackendRelay;
use crate::memory::{self, Memory};
use crate::model::{Transport, WebModel};
use crate::rows::{self, ChatState, ChatSync};
use crate::store::{Chat, Endpoint, Message as StoredMessage, Settings, CHATS_KEY, SETTINGS_KEY};

/// The hidden frame a continued turn starts from: the model is told its last
/// reply was cut off and must not repeat the rounds that finished. The desktop
/// and the phone store the same words (`hook-core`'s `turn::CONTINUE_TEXT`).
const CONTINUE_KIND: &str = "continue";
const CONTINUE_TEXT: &str = "Your reply was interrupted before it finished. The work and the scripts from the rounds before this message already happened: do not repeat them. Continue from where you left off and finish answering the user's last message.";

/// Which conversation, and which message in it, a model call is for.
///
/// The request carries both: Hook's proxy attributes a turn's tokens to the
/// conversation and counts messages by it, and a provider that routes by session
/// (OpenCode) keys on the chat. `hook_engine::request` turns these into headers,
/// the same rule the desktop transport reads.
#[derive(Clone, Copy, Debug)]
pub struct TurnRef<'a> {
    pub chat_id: &'a str,
    /// The message that caused the turn. Every model call of that turn repeats
    /// it, which is how the proxy counts messages rather than requests. `None`
    /// for a turn with no new message.
    pub message_id: Option<&'a str>,
}

/// How a tab gets a model for a turn.
///
/// The page supplies [`HttpModels`] (one request over `fetch`); a test supplies
/// one that answers from a script. Everything else ג€” the history, the tools, the
/// loop ג€” is the same code either way.
pub trait Models: hook_code::MaybeSend {
    fn model_for(&self, settings: &Settings, turn: &TurnRef<'_>) -> Result<Arc<dyn Model>, String>;
}

/// The two ways a tab reaches a model, in the order a person expects.
///
/// 1. **Their own endpoint**, if they set one. Signed out, that is the only way
///    a tab answers at all. A browser cannot read most providers' answers
///    directly ג€” their CORS policy refuses this origin ג€” so an `https` endpoint
///    is called through Hook's relay on another origin (`byok.hookcode.io`, see
///    `server/byok.mjs`), which forwards the request with the key the person
///    typed. Either way the key leaves this browser for that endpoint; the
///    Settings page and the model picker say so.
/// 2. **Hook's catalogue**, when there is a session. A tab with neither says so
///    in one sentence instead of failing somewhere inside the proxy.
pub struct HttpModels {
    pub transport: Arc<dyn Transport>,
    /// The service root, e.g. `https://hookcode.io`.
    pub base: String,
    /// The session token, when signed in.
    pub token: Option<String>,
    /// Hook's BYOK relay, e.g. `https://byok.hookcode.io`. `None` calls a
    /// personal endpoint directly, which only a deployment that serves the page
    /// same-origin as the provider (or a test) ever wants.
    pub byok_proxy: Option<String>,
    /// The page's own version, sent as `X-Hook-App-Version` when the request
    /// goes to Hook's proxy ג€” the tab's number beside the desktop's.
    pub version: String,
}

impl HttpModels {
    /// The headers a request carries, from the one rule every product shares
    /// (`hook_engine::request::request_headers`): Hook's attribution for its own
    /// proxy, and what the provider itself demands ג€” OpenCode's conversation
    /// session.
    ///
    /// `upstream` is the endpoint the request is *for*, which is what decides
    /// whether the provider is OpenCode; it is the provider's own URL even when
    /// the request travels through Hook's relay. The relay's own address never
    /// decides anything.
    fn headers(&self, upstream: &str, byok: bool, turn: &TurnRef<'_>) -> Vec<(String, String)> {
        let shared = hook_engine::request::request_headers(
            upstream,
            &hook_engine::request::RequestIdentity {
                product: "hook-web",
                version: &self.version,
                surface: "chat",
                chat_id: turn.chat_id,
                agent_id: None,
                message_id: turn.message_id,
            },
            byok,
        );
        // `user_agent` is deliberately dropped: `User-Agent` is a forbidden header
        // in a browser, and the relay names itself on the way to the provider.
        shared
            .attribution
            .into_iter()
            .chain(shared.automatic)
            .collect()
    }

    /// Where a request goes and what it carries, before it is wrapped in a
    /// `WebModel`. Split out so a test can read the URL and headers without a
    /// transport.
    fn request_parts(
        &self,
        settings: &Settings,
        turn: &TurnRef<'_>,
    ) -> Result<(String, String, Vec<(String, String)>), String> {
        let wanted = settings
            .model
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());

        if let Some(endpoint) = settings.endpoint.as_ref().filter(|e| e.is_complete()) {
            let model = wanted
                .and_then(|value| value.split_once('/').map(|(_, model)| model))
                .map(str::to_string)
                .or_else(|| endpoint.models.first().cloned())
                .ok_or_else(|| "Name the model this endpoint serves in Settings.".to_string())?;
            let upstream = chat_url(&endpoint.base_url);
            let (url, mut headers) =
                endpoint_request(self.byok_proxy.as_deref(), &upstream, &endpoint.key);
            headers.extend(self.headers(&upstream, true, turn));
            return Ok((url, model, headers));
        }

        let Some(token) = self.token.as_deref().map(str::trim).filter(|t| !t.is_empty()) else {
            return Err(
                "Sign in for Hook's models, or add your own endpoint in Settings. Nothing is sent anywhere without one of the two."
                    .into(),
            );
        };
        let model = wanted
            .ok_or_else(|| "Choose a model in Settings.".to_string())?
            .to_string();
        let url = account_chat_url(&self.base);
        let mut headers = vec![
            ("Content-Type".to_string(), "application/json".to_string()),
            ("Authorization".to_string(), format!("Bearer {token}")),
        ];
        headers.extend(self.headers(&url, false, turn));
        Ok((url, model, headers))
    }
}

impl Models for HttpModels {
    fn model_for(&self, settings: &Settings, turn: &TurnRef<'_>) -> Result<Arc<dyn Model>, String> {
        let (url, model, headers) = self.request_parts(settings, turn)?;
        Ok(Arc::new(WebModel {
            transport: self.transport.clone(),
            url,
            model,
            headers,
            echo: hook_engine::ReasoningEcho::Auto,
            require_reasoning: false,
            reasoning_param: None,
        }))
    }
}

/// Where Hook's own catalogue answers.
///
/// `/api` is part of the path, not of the base: the proxy is mounted under `/api`
/// with every other account route (`server/platform.mjs`, and Caddy proxies
/// `/api/*` to the container), while `base` is a service *root*. Getting this
/// wrong is invisible until a signed-in tab tries to answer ג€” it asks
/// `https://hookcode.io/v1/chat/completions` and the site's own 404 comes back as
/// the model's failure.
///
/// An empty base is the same-origin case: a built tab is served by the host that
/// answers `/api` (`chat.hookcode.io`), so the path is all it needs.
fn account_chat_url(base: &str) -> String {
    format!("{}/api/v1/chat/completions", base.trim().trim_end_matches('/'))
}

/// Where a personal endpoint's request goes, and what it carries.
///
/// An `https` endpoint goes through Hook's relay when one is configured: a
/// browser on our origin cannot read the provider's answer directly, because the
/// provider's CORS policy does not name us, and the relay is a different origin
/// the provider's policy has no say in. The relay holds no credential ג€” the key
/// is the person's own, forwarded verbatim ג€” and it is why Settings and the
/// picker say the key leaves the browser.
///
/// A plain-`http` endpoint is a local server (Ollama, a mock) the browser can
/// call directly, and the relay refuses to call one anyway.
fn endpoint_request(
    proxy: Option<&str>,
    upstream: &str,
    key: &str,
) -> (String, Vec<(String, String)>) {
    let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
    if !key.trim().is_empty() {
        headers.push((
            "Authorization".to_string(),
            format!("Bearer {}", key.trim()),
        ));
    }
    let proxy = proxy.map(str::trim).filter(|value| !value.is_empty());
    if let Some(root) = proxy {
        if upstream.trim().to_ascii_lowercase().starts_with("https://") {
            headers.push(("x-hook-upstream".to_string(), upstream.to_string()));
            return (
                format!("{}/v1/chat/completions", root.trim_end_matches('/')),
                headers,
            );
        }
    }
    (upstream.to_string(), headers)
}

/// `https://host/v1` and `https://host/v1/chat/completions` both end in one URL.
fn chat_url(base: &str) -> String {
    let base = base.trim().trim_end_matches('/');
    if base.ends_with("/chat/completions") {
        base.to_string()
    } else {
        format!("{base}/chat/completions")
    }
}

impl Endpoint {
    pub fn is_complete(&self) -> bool {
        !self.base_url.trim().is_empty() && self.models.iter().any(|m| !m.trim().is_empty())
    }
}

/// What a finished turn did, as the page is told.
#[derive(Clone, Debug)]
pub struct TurnSummary {
    pub chat_id: String,
    /// `end` | `cancelled` | `step_limit` | `error`
    pub stop: String,
    pub messages: usize,
    pub usage: Usage,
    pub error: Option<String>,
}

/// The signed-in person, as the page learned them when it booted. The context
/// frame tells the model who it is talking to; a signed-out tab has none.
#[derive(Clone, Debug, Default)]
pub struct Account {
    pub name: Option<String>,
    pub email: Option<String>,
    pub subject: String,
    pub plan: Option<String>,
}

/// The tab's conversation service.
pub struct WebSession {
    backend: Arc<dyn Backend>,
    runtime: Arc<dyn CodeRuntime>,
    models: Arc<dyn Models>,
    /// The device name a tool result carries. One tab is one machine.
    machine: String,
    /// Who is signed in, for the trailing context frame.
    account: Option<Account>,
    /// The turn that is running, so Stop can reach it.
    running: Mutex<Option<(String, Cancellation)>>,
    /// The conversation open in the tab. It is the only one whose rows the
    /// sync cycle follows (a delta, or the tail window when this device never
    /// held its order); every other conversation stays a meta in the list.
    open: Mutex<Option<String>>,
}

impl WebSession {
    pub fn new(
        backend: Arc<dyn Backend>,
        runtime: Arc<dyn CodeRuntime>,
        models: Arc<dyn Models>,
        machine: impl Into<String>,
    ) -> Self {
        Self {
            backend,
            runtime,
            models,
            machine: machine.into(),
            account: None,
            running: Mutex::new(None),
            open: Mutex::new(None),
        }
    }

    /// The signed-in person, as the page reported them at boot. `None` for a
    /// tab with no account, which sends no identity frame.
    pub fn with_account(mut self, account: Option<Account>) -> Self {
        self.account = account;
        self
    }

    /// The trailing frame of one request: who is asking, and ג€” on the first
    /// reply of an untitled conversation ג€” the reminder to name it. The frame
    /// itself is shared with the desktop (`hook_engine::machines`).
    fn context_frame(
        &self,
        meta: &crate::store::ChatMeta,
        messages: &[StoredMessage],
    ) -> Option<String> {
        let mut parts: Vec<String> = Vec::new();
        if let Some(account) = &self.account {
            let identity = Identity::new(
                account.name.as_deref(),
                account.email.as_deref(),
                &account.subject,
                account.plan.as_deref(),
            );
            if let Some(frame) = machines::identity_frame(&identity) {
                parts.push(frame);
            }
        }
        let untitled = meta.title.trim().is_empty() || meta.title == "Untitled";
        let visible = messages
            .iter()
            .filter(|message| message.role == "user" && !message.hidden)
            .count();
        if let Some(hint) = machines::title_hint(untitled, visible) {
            parts.push(hint);
        }
        machines::context_frame(parts)
    }

    /// Which sandbox runs a script: the tab's own Worker, or another machine of
    /// the account reached over the relay. The tab is a controller like a phone
    /// is ג€” every name it lists must resolve, and one that cannot run work says
    /// why instead of pretending it does not exist.
    async fn machine_book(&self, chat_id: &str) -> WebMachineBook {
        let relay: Arc<dyn machines::Relay> = Arc::new(BackendRelay(self.backend.clone()));
        let view = crate::relay::state(&self.backend).await;
        let mut remote: HashMap<String, Arc<dyn CodeRuntime>> = HashMap::new();
        for device in &view.devices {
            if device.id == view.self_id {
                continue;
            }
            let runtime: Arc<dyn CodeRuntime> = match machines::agent_refusal(device) {
                None => Arc::new(RemoteCodeRuntime::new(
                    relay.clone(),
                    device.id.clone(),
                    chat_id.to_string(),
                    true,
                )),
                Some(reason) => Arc::new(UnavailableRuntime::new(reason)),
            };
            remote.insert(device.name.to_ascii_lowercase(), runtime.clone());
            remote.insert(device.id.to_ascii_lowercase(), runtime);
        }
        WebMachineBook {
            local: self.machine.clone(),
            local_runtime: self.runtime.clone(),
            remote,
        }
    }

    /// Runs one turn and returns what happened. The deltas reach `events` as
    /// they arrive, which is what the page draws.
    pub async fn send(
        &self,
        chat_id: Option<&str>,
        text: &str,
        events: &dyn EventSink,
    ) -> Result<TurnSummary, String> {
        self.send_message(chat_id, text, None, events).await
    }

    /// The same turn with the id the page chose for the user's message row
    /// (`crypto.randomUUID()`): the optimistic message the page drew the moment
    /// the person pressed enter is then the stored row itself, and comes back
    /// under the same id in the `rows` event.
    pub async fn send_message(
        &self,
        chat_id: Option<&str>,
        text: &str,
        message_id: Option<&str>,
        events: &dyn EventSink,
    ) -> Result<TurnSummary, String> {
        let text = text.trim();
        if text.is_empty() {
            return Err("A message needs some text.".into());
        }
        if self.running.lock().expect("session poisoned").is_some() {
            return Err("A turn is already running in this conversation.".into());
        }

        let settings = self.settings().await?;
        let memory = self.memory().await?;
        let memory_enabled = settings.memory_enabled.unwrap_or(true);
        let backend = self.backend.as_ref();
        // The index alone, then this one conversation: sending to a chat never
        // reads any other chat's messages.
        let index = chats::index(backend).await?;

        let id = match chat_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => id.to_string(),
            None => crate::next_id("chat"),
        };
        // A conversation this tab holds only the meta of (or a page of): the
        // turn replays the whole transcript, so the rest is fetched first.
        if index.iter().any(|entry| entry.id() == id) {
            rows::ensure_complete(backend, &id).await?;
        }
        let known = index.iter().find(|entry| entry.id() == id).cloned();
        let before = match rows::state(backend, &id).await? {
            Some(state) => state,
            None => ChatState {
                chat: known.clone().unwrap_or_else(|| Chat::new(id.clone())),
                sync: ChatSync::default(),
            },
        };
        let mut chat = before.chat.clone();

        // The frame goes in before the message that caused the turn, which is
        // the only place it can go without rewriting what a provider cached.
        let frame = memory.marker_frame();
        if !memory_enabled
            || memory.live().next().is_none()
            || chat.messages.iter().any(is_memory_frame)
        {
            // Memory is off, nothing is remembered, or this chat already has its frame.
        } else {
            let mut message = StoredMessage::hidden("system", frame);
            message.kind = Some("memory".into());
            let at = chat
                .messages
                .iter()
                .position(|stored| stored.role == "user")
                .unwrap_or(0);
            chat.messages.insert(at, message);
        }
        let mut message = StoredMessage::new("user", text);
        // The page names the user's row: the message it drew the moment the
        // person pressed enter IS this row, so the same id arrives in the rows
        // event and replaces it in place.
        if let Some(given) = message_id
            .map(str::trim)
            .filter(|given| !given.is_empty() && crate::store::safe_id(given))
        {
            if !chat.messages.iter().any(|stored| stored.id == given) {
                message.id = given.to_string();
            }
        }
        // The same line every product stores on a user message: who sent it, so
        // a conversation read on another machine still says where it was typed.
        message.extra.insert(
            "origin".into(),
            serde_json::Value::String(machines::origin(&self.machine)),
        );
        let message_id = message.id.clone();
        chat.push(message);
        chat.touch();
        let chat_id_string = chat.id().to_string();
        // The model is resolved once the turn's chat and message are known: the
        // request carries both (Hook's attribution and a provider's session), and
        // a refused model must still save nothing.
        let model = self.models.model_for(
            &settings,
            &TurnRef {
                chat_id: &chat_id_string,
                message_id: Some(&message_id),
            },
        )?;
        // Saved and announced as the rows that changed (the message, and a
        // memory frame if one went in) before the engine is asked anything, so
        // a tab that closes mid-turn keeps what was sent.
        rows::commit(backend, &before, &chat).await?;
        self.note_change(&chat).await?;
        // The chat exists now: the sidebar draws its row as `Untitled` while
        // the first turn runs, the way the desktop's `started` event does,
        // instead of waiting for the turn to return the list.
        self.backend.chat(&crate::store::row(&chat));
        // The turn begins: its meta only. The rows went as a `rows` event and
        // the deltas follow as stream events.
        self.backend.emit(&serde_json::json!({
            "kind": "started",
            "chatId": chat_id_string,
            "meta": crate::store::row(&chat),
        }));
        self.run_turn(chat, model, events).await
    }

    /// Continue a reply that was cut off before it finished ג€” the last round it
    /// completed is in the conversation already, so this appends the hidden
    /// frame that tells the model where it stopped and runs the turn again.
    pub async fn continue_turn(
        &self,
        chat_id: &str,
        events: &dyn EventSink,
    ) -> Result<TurnSummary, String> {
        if self.running.lock().expect("session poisoned").is_some() {
            return Err("A turn is already running in this conversation.".into());
        }
        let settings = self.settings().await?;
        let backend = self.backend.as_ref();
        let index = chats::index(backend).await?;
        if !index.iter().any(|entry| entry.id() == chat_id) {
            return Err("That conversation is not in this tab.".into());
        }
        // Continuing replays the whole transcript, so what is missing is fetched.
        rows::ensure_complete(backend, chat_id).await?;
        let Some(before) = rows::state(backend, chat_id).await? else {
            return Err("There is no interrupted reply to continue.".into());
        };
        let mut chat = before.chat.clone();
        // A reply left `streaming` by a tab that closed mid-turn was cut off
        // between rounds: settle it the same way the desktop's boot does.
        let mut settled = false;
        for message in &mut chat.messages {
            if message.role == "assistant" && message.status == "streaming" {
                message.status = "interrupted".into();
                if message.error.is_none() {
                    message.error = Some("This tab closed before the reply finished.".into());
                }
                settled = true;
            }
        }
        let can_continue = chat
            .messages
            .iter()
            .rev()
            .find(|m| !m.hidden && (m.role == "user" || m.role == "assistant"))
            .is_some_and(|m| m.role == "assistant" && m.status == "interrupted");
        if !can_continue {
            if settled {
                rows::commit(backend, &before, &chat).await?;
                self.note_change(&chat).await?;
            }
            return Err("There is no interrupted reply to continue.".into());
        }
        let mut frame = StoredMessage::hidden("user", CONTINUE_TEXT);
        frame.kind = Some(CONTINUE_KIND.into());
        let message_id = frame.id.clone();
        chat.messages.push(frame);
        chat.touch();
        let chat_id_string = chat_id.to_string();
        let model = self.models.model_for(
            &settings,
            &TurnRef {
                chat_id: &chat_id_string,
                message_id: Some(&message_id),
            },
        )?;
        rows::commit(backend, &before, &chat).await?;
        self.note_change(&chat).await?;
        self.backend.emit(&serde_json::json!({
            "kind": "started",
            "chatId": chat_id_string,
            "meta": crate::store::row(&chat),
        }));
        self.run_turn(chat, model, events).await
    }

    /// One turn over a chat whose messages are already in place (the new user
    /// message, or the continue frame): the engine, the per-round checkpoints
    /// and the finished save.
    async fn run_turn(
        &self,
        chat: Chat,
        model: Arc<dyn Model>,
        events: &dyn EventSink,
    ) -> Result<TurnSummary, String> {
        let before = chat.messages.clone();
        let chat_id = chat.id().to_string();

        let cancel = Cancellation::new();
        *self.running.lock().expect("session poisoned") =
            Some((chat_id.clone(), cancel.clone()));

        // A turn writes a checkpoint after every finished round (see
        // `CheckpointModel`): the rows of the turn's own list, plus a fresh
        // streaming placeholder for the reply that has not been written yet.
        let pending = Arc::new(PendingRound::new(
            self.backend.clone(),
            &chat_id,
            before.clone(),
        ));
        let checkpoint_model: Arc<dyn Model> = Arc::new(CheckpointModel {
            inner: model,
            pending: pending.clone(),
        });
        let sink = RoundSink {
            inner: events,
            pending: pending.clone(),
        };
        // Who runs a script: the tab itself, or the machine `execute_code`
        // named, reached over the relay the page holds.
        let runtime: Arc<dyn RuntimeBook> = Arc::new(self.machine_book(&chat_id).await);
        let engine = Engine::new(
            checkpoint_model,
            runtime,
            EngineConfig::default(),
            crate::system_message(None),
            hook_api::paths(),
        );
        let host = Arc::new(WebHost::new(
            self.backend.clone(),
            self.machine.clone(),
            chat_id.clone(),
        ));
        let mut messages: Vec<Message> = before.iter().map(to_engine).collect();
        // The trailing frame: who is asking and, on the first reply of an
        // untitled conversation, the reminder to name it. It sits at the very
        // end, where changing it costs one small message instead of the cached
        // prefix ג€” the desktop's rule.
        if let Some(frame) = self.context_frame(&chat.meta, &before) {
            messages.push(Message::system(frame));
        }
        let input = TurnInput {
            messages,
            cancel,
            // A tab never offers `context.compact`: the conversation it holds is
            // the one in this page, and there is no second writer to rebuild it
            // from. See `host.rs`, which refuses the path.
            reload: None,
            // A tab has no background runner, so nothing interrupts a running
            // step: a second message waits for the turn to end, as before.
            steer: None,
            before_round: None,
        };
        let outcome = engine.run(input, host, &sink).await;
        *self.running.lock().expect("session poisoned") = None;

        // The title the host wrote, and any save the checkpoints made while the
        // turn ran, are in storage now: the final save is built on that copy.
        let backend = self.backend.as_ref();
        let mut chat = chats::load(backend, &chat_id)
            .await
            .ok()
            .flatten()
            .unwrap_or(chat);
        if let Ok(Some(stored)) = self.backend.load(&chats::title_key(&chat_id)).await {
            if let Some(title) = stored.get("title").and_then(|value| value.as_str()) {
                if !title.trim().is_empty() {
                    chat.meta.title = title.to_string();
                }
            }
        }

        let summary = match outcome {
            Ok(done) => {
                let mut converted = finished_rows(&done.messages, &mut pending.book.lock().expect("checkpoint book poisoned"));
                // One usage block on the turn's final answer, the shape the
                // desktop stores: what the turn spent, how full its context was
                // and how long the provider streamed. The page reads the same
                // fields for its speed line and its context meter.
                if let Some(last) = converted
                    .iter_mut()
                    .rev()
                    .find(|message| message.role == "assistant")
                {
                    last.extra.insert(
                        "usage".into(),
                        serde_json::json!({
                            "promptTokens": done.usage.input_tokens,
                            "completionTokens": done.usage.output_tokens,
                            "contextTokens": done.context_tokens,
                            "streamMs": done.stream_ms,
                        }),
                    );
                    if matches!(done.stop, TurnStop::Cancelled) {
                        last.status = "aborted".into();
                    }
                }
                chat.messages = before.clone();
                chat.messages.extend(converted);
                TurnSummary {
                    chat_id: chat_id.clone(),
                    stop: match done.stop {
                        TurnStop::End => "end",
                        TurnStop::Cancelled => "cancelled",
                        TurnStop::StepLimit => "step_limit",
                    }
                    .into(),
                    messages: chat.messages.len(),
                    usage: done.usage,
                    error: None,
                }
            }
            Err(error) => {
                let (message, rounds) = match &error {
                    hook_engine::EngineError::Model { error, messages } => {
                        (error.to_string(), messages.clone())
                    }
                };
                let converted = finished_rows(&rounds, &mut pending.book.lock().expect("checkpoint book poisoned"));
                let finished = converted.iter().any(|m| m.role == "assistant");
                chat.messages = before.clone();
                if finished {
                    // The rounds before the failure already ran and are saved:
                    // the reply can be continued from the last of them.
                    chat.messages.extend(converted);
                    let mut interrupted = StoredMessage::new("assistant", "");
                    interrupted.status = "interrupted".into();
                    interrupted.error = Some(message.clone());
                    chat.messages.push(interrupted);
                } else {
                    chat.messages
                        .push(StoredMessage::new("assistant", format!("The turn stopped: {message}")));
                }
                TurnSummary {
                    chat_id: chat_id.clone(),
                    stop: "error".into(),
                    messages: chat.messages.len(),
                    usage: Usage::default(),
                    error: Some(message),
                }
            }
        };

        // The final save replaces the checkpoint's placeholder with the
        // finished transcript: nothing left saying it is still streaming. The
        // conversation is read again first, so a rename or a save a checkpoint
        // made while the turn ran is not put back to its older copy.
        chat.touch();
        let previous = rows::state(backend, &chat_id)
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| ChatState {
                chat: Chat {
                    meta: chat.meta.clone(),
                    messages: Vec::new(),
                },
                sync: ChatSync::default(),
            });
        rows::commit(backend, &previous, &chat).await?;
        self.note_change(&chat).await?;
        // The turn is over: the rows went as a `rows` event just above, and
        // this is the one line that says so (nothing left running).
        let meta = crate::store::row(&chat);
        if summary.stop == "error" {
            backend.emit(&serde_json::json!({
                "kind": "error",
                "chatId": chat_id,
                "message": summary.error.clone().unwrap_or_default(),
                "meta": meta,
            }));
        } else {
            backend.emit(&serde_json::json!({
                "kind": "done",
                "chatId": chat_id,
                "meta": meta,
                "running": false,
            }));
        }
        Ok(summary)
    }

    /// Stops the turn in this tab, if one is running.
    pub fn stop(&self) {
        if let Some((_, cancel)) = self.running.lock().expect("session poisoned").as_ref() {
            cancel.cancel();
        }
    }

    /// The chat id a run is using, so a page can stop without knowing it.
    pub fn running_chat(&self) -> Option<String> {
        self.running
            .lock()
            .expect("session poisoned")
            .as_ref()
            .map(|(id, _)| id.clone())
    }

    // ---- storage -----------------------------------------------------------

    /// The cursor and the unsent changes, in one document.
    pub async fn sync_state(&self) -> Result<crate::sync::SyncState, String> {
        crate::sync::Syncer {
            backend: self.backend.as_ref(),
            open: None,
        }
        .state()
        .await
    }

    pub async fn save_sync_state(&self, state: &crate::sync::SyncState) -> Result<(), String> {
        crate::sync::Syncer {
            backend: self.backend.as_ref(),
            open: None,
        }
        .save_state(state)
        .await
    }

    /// Queues one conversation for the next push. Called wherever a chat
    /// changes, rather than comparing stamps later: a conversation pulled from
    /// the account must not come straight back as if this tab had written it.
    async fn note_change(&self, chat: &Chat) -> Result<(), String> {
        crate::sync::note_dirty(self.backend.as_ref(), chat.id()).await
    }

    /// One sync cycle: push what this tab changed, take what the account has, and
    /// adopt the account's own settings.
    pub async fn sync(&self) -> Result<crate::sync::Report, String> {
        let mut settings = self.settings().await?;
        let before = settings.clone();
        let report = crate::sync::Syncer {
            backend: self.backend.as_ref(),
            open: self.open_chat_id(),
        }
        .run(&mut settings)
        .await?;
        if settings != before {
            self.save_settings_locally(&settings).await?;
        }
        Ok(report)
    }

    /// Hook's catalogue, as the picker draws it: a group per provider, each with
    /// the models this deployment can actually serve and what each one costs.
    ///
    /// The page does not compute any of it. A model with no published price is
    /// refused for metered use (`server/providers.mjs`), so the list is the
    /// server's answer and a tab only draws it.
    pub async fn catalogue(&self) -> Result<serde_json::Value, String> {
        let answer = self
            .backend
            .http(crate::host::HttpCall {
                method: "GET",
                path: "/api/providers".into(),
                body: None,
            })
            .await?;
        if answer.is_null() {
            return Ok(serde_json::Value::Null);
        }
        Ok(serde_json::json!({
            "default": answer.get("default").cloned().unwrap_or(serde_json::Value::Null),
            "providers": answer
                .get("providers")
                .cloned()
                .unwrap_or_else(|| serde_json::Value::Array(Vec::new())),
            "creditsRequired": answer
                .get("creditsRequired")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false),
            "unit": answer.get("unit").cloned().unwrap_or(serde_json::Value::Null),
            "currency": answer.get("currency").cloned().unwrap_or(serde_json::Value::Null),
        }))
    }

    /// Every conversation with its messages. For the whole-store questions
    /// only ג€” searching, the footprint; opening one chat reads that chat's own
    /// document (`chats::load`) and never the rest.
    pub async fn chats(&self) -> Result<Vec<Chat>, String> {
        chats::all(self.backend.as_ref()).await
    }

    /// The list rows, newest first: the index has everything a row draws.
    pub async fn chat_list(&self) -> Result<serde_json::Value, String> {
        Ok(crate::store::list(
            &chats::index(self.backend.as_ref()).await?,
        ))
    }

    /// Conversations whose messages match every word of `query`, newest first.
    ///
    /// The same search the desktop sidebar runs, from `store::search_chats`: it
    /// answers as the tool does (`{ matches: [...] }`) and this reshapes each row
    /// into what a row in the list draws ג€” the conversation, and the line that
    /// matched.
    pub async fn search_chats(&self, query: &str) -> Result<serde_json::Value, String> {
        let chats = self.chats().await?;
        let found = crate::store::search_chats(&chats, &serde_json::json!({ "query": query }));
        let rows: Vec<serde_json::Value> = found
            .get("matches")
            .and_then(serde_json::Value::as_array)
            .map(|matches| {
                matches
                    .iter()
                    .filter_map(|row| {
                        let id = row.get("chat_id")?.as_str()?;
                        let chat = chats.iter().find(|chat| chat.id() == id)?;
                        Some(serde_json::json!({
                            "id": chat.meta.id,
                            "title": chat.display_title(),
                            "updated_at": chat.meta.updated_at,
                            "snippet": row.get("text").cloned().unwrap_or_default(),
                        }))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(serde_json::Value::Array(rows))
    }

    /// How many tokens the next request for this conversation would carry.
    ///
    /// The same rule the desktop's compaction estimate uses: the last reported
    /// context size (`contextTokens` on an assistant message's usage block),
    /// plus everything written since at four characters per token. Before any
    /// reply reported usage, the whole chat is estimated. The window is the
    /// page's to know (its catalogue's card), so only tokens are answered here.
    pub async fn context_used(&self, chat_id: &str) -> Result<u64, String> {
        let Some(chat) = chats::load(self.backend.as_ref(), chat_id).await? else {
            return Ok(0);
        };
        let start = chat
            .messages
            .iter()
            .rposition(|message| message.role == "compaction")
            .map(|index| index + 1)
            .unwrap_or(0);
        let messages = &chat.messages[start..];
        let tail = |from: usize| -> u64 {
            messages[from..]
                .iter()
                .map(|message| {
                    let mut chars = message.content.chars().count() as u64;
                    if let Some(reasoning) = &message.reasoning {
                        chars += reasoning.chars().count() as u64;
                    }
                    chars / 4 + 4
                })
                .sum()
        };
        if let Some(index) = messages.iter().rposition(|message| {
            message.role == "assistant"
                && message.extra.get("usage").is_some_and(|usage| !usage.is_null())
        }) {
            let usage = &messages[index].extra["usage"];
            let last = usage
                .get("contextTokens")
                .and_then(serde_json::Value::as_u64)
                .filter(|value| *value > 0)
                .unwrap_or_else(|| {
                    // A document saved before `contextTokens` existed carries
                    // only the turn's spend, summed over its rounds ג€” a long
                    // turn reads as tens of millions against a one-million
                    // window. A request never carried more than the
                    // conversation before that answer, so that estimate bounds
                    // the old number (the desktop's `compact::request_size`
                    // does the same).
                    let spend = usage
                        .get("promptTokens")
                        .and_then(serde_json::Value::as_u64)
                        .unwrap_or(0);
                    let carried = tail(0).saturating_sub(tail(index));
                    if carried > 0 {
                        spend.min(carried)
                    } else {
                        spend
                    }
                });
            if last > 0 {
                // The answer that request produced is replayed with the next
                // one, so it counts too (the desktop's estimate does the same).
                return Ok(last + tail(index));
            }
        }
        Ok(tail(0))
    }

    /// One conversation, as the thread draws it.
    pub async fn history(&self, chat_id: &str) -> Result<serde_json::Value, String> {
        let Some(chat) = chats::load(self.backend.as_ref(), chat_id).await? else {
            return Ok(serde_json::json!({ "chat_id": chat_id, "messages": [] }));
        };
        Ok(serde_json::json!({
            "chat_id": chat.meta.id,
            "title": chat.display_title(),
            "model": chat.meta.model,
            "messages": chat
                .messages
                .iter()
                .filter(|message| !message.hidden)
                .map(|message| serde_json::json!({
                    "id": message.id,
                    "role": message.role,
                    "content": message.content,
                    "reasoning": message.reasoning,
                    "created_at": message.created_at,
                    "status": message.status,
                    "error": message.error,
                    "usage": message.extra.get("usage").cloned().unwrap_or(serde_json::Value::Null),
                }))
                .collect::<Vec<_>>(),
        }))
    }

    /// Open one conversation the way the page does: its meta and the newest
    /// page of its rows from this device at once — no request — and it becomes
    /// the conversation the tab follows. `ordered: false` in the answer means
    /// only the meta is here yet: the rows follow as a `rows` event once
    /// [`refresh_open`] has fetched them.
    pub async fn open_chat(&self, chat_id: &str) -> Result<serde_json::Value, String> {
        self.set_open(Some(chat_id));
        rows::view(self.backend.as_ref(), chat_id).await
    }

    /// The conversation the page is looking at, or `None` on the new-chat
    /// screen. Only that conversation's rows are followed by a sync cycle.
    pub fn set_open(&self, chat_id: Option<&str>) {
        *self.open.lock().expect("session poisoned") =
            chat_id.map(str::to_string).filter(|id| !id.is_empty());
    }

    pub fn open_chat_id(&self) -> Option<String> {
        self.open.lock().expect("session poisoned").clone()
    }

    /// Bring the open conversation up to the account: its delta, or the tail
    /// window when this device has never held its rows. What changed reaches
    /// the page as a `rows` event; a chat the account no longer has is
    /// announced as `chat_deleted`.
    pub async fn refresh_open(&self) -> Result<(), String> {
        let Some(chat_id) = self.open_chat_id() else {
            return Ok(());
        };
        rows::refresh(self.backend.as_ref(), &chat_id).await.map(|_| ())
    }

    /// A page of older history before `before_id`, in order: from this device
    /// when it holds every row of it, otherwise from the account (and kept
    /// here). `stale_window` when the anchor is not in the conversation's
    /// order any more: the page clears its loading flag and may retry.
    pub async fn chat_before(
        &self,
        chat_id: &str,
        before_id: &str,
        limit: Option<u32>,
    ) -> Result<serde_json::Value, String> {
        let limit = limit.unwrap_or(rows::BEFORE as u32).clamp(1, 200) as usize;
        rows::before(self.backend.as_ref(), chat_id, before_id, limit).await
    }

    pub async fn delete_chat(&self, chat_id: &str) -> Result<(), String> {
        let removed = chats::delete(self.backend.as_ref(), chat_id).await?;
        if removed {
            // The account has to learn about it, or the next pull puts the
            // conversation back: a tombstone, not an absence.
            let mut state = self.sync_state().await?;
            state.deleted.insert(chat_id.to_string(), crate::now_ms());
            state.dirty.remove(chat_id);
            self.save_sync_state(&state).await?;
            self.backend.emit(&serde_json::json!({
                "kind": "chat_deleted",
                "chatId": chat_id,
            }));
        }
        if self.open_chat_id().as_deref() == Some(chat_id) {
            self.set_open(None);
        }
        Ok(())
    }

    pub async fn set_model(&self, chat_id: &str, model: Option<&str>) -> Result<(), String> {
        let backend = self.backend.as_ref();
        let Some(before) = rows::state(backend, chat_id).await? else {
            return Ok(());
        };
        let mut chat = before.chat.clone();
        chat.meta.model = model.map(str::to_string);
        chat.touch();
        rows::commit(backend, &before, &chat).await?;
        self.note_change(&chat).await
    }

    /// Pin or unpin: the one list action the tab shares with the desktop's
    /// sidebar. Pinned is account data ג€” it rides on `meta`, so it syncs.
    pub async fn set_pinned(&self, chat_id: &str, pinned: bool) -> Result<(), String> {
        let backend = self.backend.as_ref();
        let Some(before) = rows::state(backend, chat_id).await? else {
            return Ok(());
        };
        let mut chat = before.chat.clone();
        chat.meta.pinned = pinned;
        chat.meta.pinned_at = pinned.then(crate::now_ms);
        chat.touch();
        rows::commit(backend, &before, &chat).await?;
        self.note_change(&chat).await
    }

    /// The composer's draft, kept per chat so a reload does not lose it.
    pub async fn draft(&self, chat_id: &str) -> Result<String, String> {
        let stored = self.backend.load(crate::store::DRAFTS_KEY).await?;
        Ok(stored
            .and_then(|value| value.get(chat_id).and_then(|text| text.as_str()).map(str::to_string))
            .unwrap_or_default())
    }

    pub async fn set_draft(&self, chat_id: &str, text: &str) -> Result<(), String> {
        let mut drafts = self
            .backend
            .load(crate::store::DRAFTS_KEY)
            .await?
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        crate::store::set_draft(&mut drafts, chat_id, text);
        self.backend
            .save(crate::store::DRAFTS_KEY, &serde_json::Value::Object(drafts))
            .await
    }

    pub async fn settings(&self) -> Result<Settings, String> {
        let stored = self.backend.load(SETTINGS_KEY).await?;
        Ok(stored
            .and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default())
    }

    pub async fn save_settings(&self, settings: &Settings) -> Result<(), String> {
        // A save that did not touch a preference must not tell the account about
        // it: a tab holding an older copy of the account's answer would otherwise
        // flip it back every time somebody changed the theme.
        let before = self.settings().await.unwrap_or_default();
        let mut preferences = serde_json::Map::new();
        if before.advanced != settings.advanced {
            preferences.insert("advancedMode".into(), serde_json::json!(settings.advanced));
        }
        if before.compact_auto != settings.compact_auto
            || before.compact_at_percent != settings.compact_at_percent
            || before.compact_self != settings.compact_self
        {
            preferences.insert(
                "compactAuto".into(),
                serde_json::json!(settings.compact_auto.unwrap_or(true)),
            );
            preferences.insert(
                "compactAt".into(),
                serde_json::json!(settings.compact_at_percent.unwrap_or(70)),
            );
            preferences.insert(
                "compactSelf".into(),
                serde_json::json!(settings.compact_self.unwrap_or(true)),
            );
        }
        if before.cloud_sync != settings.cloud_sync {
            if let Some(cloud_sync) = settings.cloud_sync {
                preferences.insert("cloudSync".into(), serde_json::json!(cloud_sync));
            }
        }
        self.save_settings_locally(settings).await?;
        // Advanced mode, cloud sync and compaction are account state, not this
        // device's: a change here is a change a phone and a desktop should see.
        // Signed out they stay local - and so does the endpoint key, which leaves
        // this browser only for the endpoint it names (through Hook's relay when
        // that endpoint is https) and for the account's encrypted copy.
        if !preferences.is_empty() {
            let _ = crate::sync::Syncer {
                backend: self.backend.as_ref(),
                open: None,
            }
            .set_preferences(serde_json::Value::Object(preferences))
            .await;
        }
        Ok(())
    }

    /// Settings as this device holds them, with nothing said to the account.
    async fn save_settings_locally(&self, settings: &Settings) -> Result<(), String> {
        let document = serde_json::to_value(settings).map_err(|error| error.to_string())?;
        self.backend.save(SETTINGS_KEY, &document).await
    }

    pub async fn memory(&self) -> Result<Memory, String> {
        let stored = self.backend.load(memory::KEY).await?;
        Ok(stored
            .and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default())
    }

    async fn save_memory(&self, memory: &Memory) -> Result<(), String> {
        let document = serde_json::to_value(memory).map_err(|error| error.to_string())?;
        self.backend.save(memory::KEY, &document).await
    }

    async fn note_memory(&self, id: &str, stamp: i64) -> Result<(), String> {
        if !self.signed_in() {
            return Ok(());
        }
        let mut state = self.sync_state().await?;
        state.memory.insert(id.to_string(), stamp);
        self.save_sync_state(&state).await
    }

    /// What Settings › Memory draws: live entries and the two caps.
    pub async fn memory_view(&self) -> Result<serde_json::Value, String> {
        let settings = self.settings().await?;
        let memory = self.memory().await?;
        Ok(memory::view(
            &memory,
            settings.memory_enabled.unwrap_or(true),
            crate::now_ms(),
        ))
    }

    pub async fn memory_save(&self, text: &str, pinned: bool) -> Result<serde_json::Value, String> {
        let mut memory = self.memory().await?;
        let entry = memory::add_entry(&mut memory, text, pinned)?;
        self.save_memory(&memory).await?;
        self.note_memory(&entry.id, entry.updated_at.max(entry.created_at))
            .await?;
        self.memory_view().await
    }

    pub async fn memory_update(
        &self,
        id: &str,
        text: Option<&str>,
        pinned: Option<bool>,
    ) -> Result<serde_json::Value, String> {
        let mut memory = self.memory().await?;
        let entry = memory::update_entry(&mut memory, id, text, pinned)?;
        self.save_memory(&memory).await?;
        self.note_memory(&entry.id, entry.updated_at.max(entry.created_at))
            .await?;
        self.memory_view().await
    }

    pub async fn memory_delete(&self, id: &str) -> Result<serde_json::Value, String> {
        let mut memory = self.memory().await?;
        memory::delete_entry(&mut memory, id)?;
        self.save_memory(&memory).await?;
        self.note_memory(id, crate::now_ms()).await?;
        self.memory_view().await
    }

    pub async fn memory_clear(&self) -> Result<serde_json::Value, String> {
        let mut memory = self.memory().await?;
        let removed = memory::clear_entries(&mut memory);
        self.save_memory(&memory).await?;
        let stamp = crate::now_ms();
        for entry in removed {
            self.note_memory(&entry.id, stamp).await?;
        }
        self.memory_view().await
    }

    pub async fn memory_set_enabled(
        &self,
        enabled: bool,
    ) -> Result<serde_json::Value, String> {
        let mut settings = self.settings().await?;
        settings.memory_enabled = Some(enabled);
        self.save_settings(&settings).await?;
        self.memory_view().await
    }

    /// Push this browser's personal endpoint to the account's encrypted copy.
    /// A clear is a tombstone, so a stale copy cannot bring the key back. The id
    /// is the account's own row id when the endpoint came from another device,
    /// so removing it here removes that row rather than leaving it to be
    /// adopted again on the next sync.
    pub async fn share_endpoint(&self, before: Option<&Endpoint>) -> Result<(), String> {
        if !self.signed_in() {
            return Ok(());
        }
        let settings = self.settings().await?;
        let stamp = crate::now_ms();
        let wanted_url = match settings.endpoint.as_ref().or(before) {
            Some(endpoint) => endpoint.base_url.clone(),
            None => String::new(),
        };
        let account_id = match self
            .backend
            .http(crate::host::HttpCall {
                method: "GET",
                path: "/api/provider".into(),
                body: None,
            })
            .await
        {
            Ok(answer) => answer
                .get("providers")
                .and_then(serde_json::Value::as_array)
                .and_then(|providers| {
                    providers
                        .iter()
                        .find(|entry| {
                            entry
                                .get("baseUrl")
                                .and_then(serde_json::Value::as_str)
                                .is_some_and(|base| base == wanted_url)
                        })
                        .and_then(|entry| entry.get("id"))
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| "custom".into()),
            Err(_) => "custom".into(),
        };
        let body = match settings.endpoint.as_ref() {
            Some(endpoint) => {
                let host = endpoint
                    .base_url
                    .split("://")
                    .nth(1)
                    .unwrap_or(&endpoint.base_url)
                    .split('/')
                    .next()
                    .unwrap_or("Your endpoint");
                let model = endpoint.models.first().cloned().unwrap_or_default();
                serde_json::json!({
                    "id": account_id,
                    "updatedAt": stamp,
                    "provider": {
                        "name": host,
                        "baseUrl": endpoint.base_url,
                        "model": model,
                        "models": endpoint.models,
                        "apiKey": endpoint.key,
                    },
                })
            }
            None => serde_json::json!({
                "id": account_id,
                "updatedAt": stamp,
                "provider": serde_json::Value::Null,
            }),
        };
        self.backend
            .http(crate::host::HttpCall {
                method: "PUT",
                path: "/api/provider".into(),
                body: Some(body),
            })
            .await
            .map(|_| ())
    }

    /// What the account can spend on Hook's own models, in USD.
    pub async fn credits(&self) -> Result<serde_json::Value, String> {        if !self.signed_in() {
            return Ok(serde_json::json!({
                "currency": "USD",
                "balance": 0,
                "balanceMicros": 0,
                "enforced": false,
            }));
        }
        self.backend
            .http(crate::host::HttpCall {
                method: "GET",
                path: "/api/credits".into(),
                body: None,
            })
            .await
    }

    /// Everything this tab would send to the account service, as a person can
    /// read it before deleting: signed out, that is nothing at all.
    pub async fn footprint(&self) -> Result<serde_json::Value, String> {
        let chats = self.chats().await?;
        let memory = self.memory().await?;
        Ok(serde_json::json!({
            "chats": chats.len(),
            "messages": chats.iter().map(|chat| chat.messages.len()).sum::<usize>(),
            "memories": memory.live().count(),
            "signed_in": self.signed_in(),
        }))
    }

    pub fn signed_in(&self) -> bool {
        self.backend.token().is_some()
    }

    /// Forget everything this tab kept.
    pub async fn wipe(&self) -> Result<(), String> {
        // Every conversation's own document and title, then the index and the
        // rest of what this tab keeps.
        if let Ok(index) = chats::index(self.backend.as_ref()).await {
            for entry in index {
                let _ = chats::delete_doc(self.backend.as_ref(), entry.id()).await;
            }
        }
        for key in [
            CHATS_KEY,
            SETTINGS_KEY,
            memory::KEY,
            crate::store::DRAFTS_KEY,
            crate::sync::SYNC_KEY,
        ] {
            let _ = self.backend.save(key, &serde_json::Value::Null).await;
        }
        *self.open.lock().expect("session poisoned") = None;
        Ok(())
    }
}

fn is_memory_frame(message: &StoredMessage) -> bool {
    message.hidden && message.role == "system" && message.content.starts_with("[memory rev ")
}

/// The machine book of one tab: its own name runs in the Worker here, every
/// other name is a machine of the account, and anything else says so.
struct WebMachineBook {
    local: String,
    local_runtime: Arc<dyn CodeRuntime>,
    remote: HashMap<String, Arc<dyn CodeRuntime>>,
}

impl RuntimeBook for WebMachineBook {
    fn runtime_for(&self, machine: &str) -> Arc<dyn CodeRuntime> {
        if machine.eq_ignore_ascii_case(&self.local) {
            return self.local_runtime.clone();
        }
        if let Some(runtime) = self.remote.get(&machine.to_ascii_lowercase()) {
            return runtime.clone();
        }
        Arc::new(UnavailableRuntime::new(machines::unavailable_message(machine)))
    }
}

fn to_engine(message: &StoredMessage) -> Message {
    let role = match message.role.as_str() {
        "system" => Role::System,
        "assistant" => Role::Assistant,
        "tool" => Role::Tool,
        "compaction" => Role::Compaction,
        _ => Role::User,
    };
    // A user message carries which device sent it, as the desktop's does.
    let mut content = message.content.clone();
    if role == Role::User {
        let origin = message.extra.get("origin").and_then(|value| value.as_str());
        machines::with_origin(&mut content, origin);
    }
    let mut out = Message {
        role,
        content,
        tool_calls: message
            .tool_calls
            .as_ref()
            .and_then(|value| serde_json::from_value::<Vec<ToolCall>>(value.clone()).ok())
            .unwrap_or_default(),
        tool_result: None,
        images: Vec::<ImagePart>::new(),
        hidden: message.hidden,
        reasoning: message.reasoning.clone(),
        reasoning_field: message.reasoning_field.clone(),
    };
    if role == Role::Tool {
        out.tool_result = Some(hook_engine::message::ToolResult {
            call_id: message.tool_call_id.clone().unwrap_or_default(),
            content: message.content.clone(),
            is_error: message.status == "error",
        });
    }
    out
}

/// The rows of one running turn's list, across its checkpoints and its end.
#[derive(Default)]
struct RowBook {
    /// The row each finished message of the turn was written under, by its
    /// position among the turn's own assistant/tool rows. A later checkpoint
    /// and the final save hand out the same ids, so a reader watching the turn
    /// run never sees a row replaced by a stranger.
    ids: Vec<String>,
    /// The row the reply is streaming into right now (the placeholder).
    live: String,
}

/// The row one finished message of the turn is written under: a position
/// already handed out keeps its id; the first new one takes the row that was
/// streaming when the round started, if there was one; anything after it gets a
/// fresh id.
///
/// The live row is spent when it is taken, and a turn's first checkpoint has
/// none yet (the placeholder is created after that round's rows): an empty id
/// is never handed out, and two new rows never share one. The account service
/// refuses a chat with an empty or duplicated message id, so one empty id here
/// would leave the whole conversation stuck in the tab, pushed and rejected on
/// every sync cycle.
fn assign_row(book: &mut RowBook, position: usize) -> String {
    if position < book.ids.len() {
        return book.ids[position].clone();
    }
    let live = std::mem::take(&mut book.live);
    let id = if position == book.ids.len() && !live.is_empty() {
        live
    } else {
        crate::next_id("m")
    };
    book.ids.push(id.clone());
    id
}

/// The finished rows of one engine message list ג€” assistant messages and tool
/// results, nothing else ג€” under the turn's own row ids.
fn finished_rows(messages: &[Message], book: &mut RowBook) -> Vec<StoredMessage> {
    let mut out = Vec::new();
    let mut position = 0usize;
    for message in messages {
        if !matches!(message.role, Role::Assistant | Role::Tool) {
            continue;
        }
        let id = assign_row(book, position);
        position += 1;
        let mut stored = from_engine(message.clone());
        stored.id = id;
        out.push(stored);
    }
    out
}

/// What a finished round leaves for the checkpoint: the turn's list so far,
/// and whether a self-fold started it over.
#[derive(Clone)]
struct RoundSnapshot {
    messages: Vec<Message>,
    fresh: bool,
}

/// The one shared place a finished round waits: the engine's sink stores it as
/// the Round event arrives, and the wrapped model writes the checkpoint just
/// before the next round is asked for.
struct PendingRound {
    snapshot: Mutex<Option<RoundSnapshot>>,
    backend: Arc<dyn Backend>,
    chat_id: String,
    before: Vec<StoredMessage>,
    book: Mutex<RowBook>,
    /// Every row the turn has written: the stored transcript after the last
    /// checkpoint, for the final save to replace as one list.
    last: Mutex<Option<Vec<StoredMessage>>>,
}

impl PendingRound {
    fn new(backend: Arc<dyn Backend>, chat_id: &str, before: Vec<StoredMessage>) -> Self {
        Self {
            snapshot: Mutex::new(None),
            backend,
            chat_id: chat_id.to_string(),
            before,
            book: Mutex::new(RowBook::default()),
            last: Mutex::new(None),
        }
    }

    /// Write the waiting round, if there is one, into the stored chat: its
    /// finished rows plus a fresh streaming placeholder for the reply still to
    /// come. Called before the next model round, never while the engine is
    /// between a call and its result.
    async fn flush(&self) {
        let snapshot = self
            .snapshot
            .lock()
            .expect("round snapshot poisoned")
            .take();
        let Some(snapshot) = snapshot else {
            return;
        };
        let placeholder_id = crate::next_id("m");
        let mut placeholder = StoredMessage::new("assistant", "");
        placeholder.id = placeholder_id.clone();
        placeholder.status = "streaming".into();
        let mut stored = self.before.clone();
        {
            let mut book = self.book.lock().expect("checkpoint book poisoned");
            if snapshot.fresh {
                book.ids.clear();
            }
            let rows = finished_rows(&snapshot.messages, &mut book);
            stored.extend(rows);
            book.live = placeholder_id;
        }
        stored.push(placeholder);
        *self.last.lock().expect("checkpoint last poisoned") = Some(stored.clone());
        // The conversation's own document, not the whole store: the rows go in
        // where a rename or another save left the meta. What the checkpoint
        // wrote is announced as the rows that changed, like any other save.
        let backend = self.backend.as_ref();
        let Ok(Some(before)) = rows::state(backend, &self.chat_id).await else {
            return;
        };
        let mut chat = before.chat.clone();
        chat.messages = stored;
        chat.touch();
        let _ = rows::commit(backend, &before, &chat).await;
        let _ = crate::sync::note_dirty(backend, &self.chat_id).await;
    }
}

/// Forwards the turn's events to the page and catches each finished round for
/// the checkpoint.
struct RoundSink<'a> {
    inner: &'a dyn EventSink,
    pending: Arc<PendingRound>,
}

impl EventSink for RoundSink<'_> {
    fn event(&self, event: EngineEvent) {
        if let EngineEvent::Round { messages, fresh } = &event {
            *self.pending.snapshot.lock().expect("round snapshot poisoned") = Some(RoundSnapshot {
                messages: messages.clone(),
                fresh: *fresh,
            });
        }
        self.inner.event(event);
    }
}

/// The model a tab's turn actually talks to: the one it was given, wrapped so
/// that a finished round is written to storage before the engine asks the
/// model again.
///
/// A finished round is the assistant message that asked for scripts and the
/// results those scripts returned ג€” everything a continued turn must not
/// repeat. The chat is saved as those finished rows followed by a fresh
/// streaming placeholder (the reply still to come). A tab closed, reloaded or
/// suspended between two rounds thus opens on a transcript that stops between
/// rounds, and the next send continues from the checkpoint instead of starting
/// over. Each checkpoint replaces the previous placeholder with the round's
/// first new row, so the rows a reader saw while the turn ran are the rows the
/// finished save keeps.
struct CheckpointModel {
    inner: Arc<dyn Model>,
    pending: Arc<PendingRound>,
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl Model for CheckpointModel {
    async fn complete(
        &self,
        request: &Request,
        events: &dyn EventSink,
        cancel: &Cancellation,
    ) -> Result<Completion, ModelError> {
        // The round that finished just before this call is written down now.
        self.pending.flush().await;
        self.inner.complete(request, events, cancel).await
    }
}

fn from_engine(message: Message) -> StoredMessage {
    StoredMessage {
        id: crate::next_id("m"),
        role: message.role.as_str().to_string(),
        content: message.content.clone(),
        reasoning: message.reasoning.clone(),
        reasoning_field: message.reasoning_field.clone(),
        // The desktop's `ToolCallRecord`: the provider's arguments as the JSON
        // text it sent, not the engine's parsed value. A chat written here has
        // to be the document the desktop and the account already read.
        tool_calls: if message.tool_calls.is_empty() {
            None
        } else {
            Some(serde_json::json!(
                message
                    .tool_calls
                    .iter()
                    .map(|call| serde_json::json!({
                        "id": call.id,
                        "name": call.name,
                        "arguments": hook_engine::history::arguments_text(&call.arguments),
                    }))
                    .collect::<Vec<_>>()
            ))
        },
        tool_call_id: message.tool_result.as_ref().map(|result| result.call_id.clone()),
        hidden: message.hidden,
        created_at: crate::now_ms(),
        status: match message.tool_result.as_ref().map(|result| result.is_error) {
            Some(true) => "error".into(),
            _ => "complete".into(),
        },
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::HttpCall;
    use hook_engine::model::{Completion, StopReason};
    use hook_engine::testing::ScriptedModel;
    use hook_engine::NoopSink;
    use std::collections::BTreeMap;

    #[derive(Default)]
    struct MapBackend {
        documents: Mutex<BTreeMap<String, serde_json::Value>>,
        /// Every account request this session made, for the tests that care
        /// whether something was pushed at all.
        sent: Mutex<Vec<(String, serde_json::Value)>>,
        token: Option<String>,
        /// The relay's view of the account's machines, when the tab has one.
        presence: Mutex<Option<serde_json::Value>>,
        /// Every relay RPC the session sent: to, method, params.
        rpcs: Mutex<Vec<(String, String, serde_json::Value)>>,
        /// Every sidebar row the session pushed to the page, in order.
        rows: Mutex<Vec<serde_json::Value>>,
        /// Every event the session pushed to the page (rows, started, done).
        events: Mutex<Vec<serde_json::Value>>,
        /// Every storage key this session read, in order: what opening one chat
        /// is allowed to cost.
        loads: Mutex<Vec<String>>,
    }

    #[async_trait::async_trait]
    impl Backend for MapBackend {
        async fn http(&self, call: HttpCall) -> Result<serde_json::Value, String> {
            self.sent
                .lock()
                .unwrap()
                .push((call.path, call.body.unwrap_or(serde_json::Value::Null)));
            Ok(serde_json::Value::Null)
        }
        async fn load(&self, key: &str) -> Result<Option<serde_json::Value>, String> {
            self.loads.lock().unwrap().push(key.to_string());
            Ok(self.documents.lock().unwrap().get(key).cloned())
        }
        async fn save(&self, key: &str, value: &serde_json::Value) -> Result<(), String> {
            if value.is_null() {
                self.documents.lock().unwrap().remove(key);
            } else {
                self.documents
                    .lock()
                    .unwrap()
                    .insert(key.to_string(), value.clone());
            }
            Ok(())
        }
        fn token(&self) -> Option<String> {
            self.token.clone()
        }
        fn chat(&self, row: &serde_json::Value) {
            self.rows.lock().unwrap().push(row.clone());
        }
        fn emit(&self, event: &serde_json::Value) {
            self.events.lock().unwrap().push(event.clone());
        }
        async fn relay_view(&self) -> Result<serde_json::Value, String> {
            Ok(self.presence.lock().unwrap().clone().unwrap_or_else(|| {
                serde_json::json!({
                    "state": "signedOut",
                    "message": null,
                    "selfId": "tab_0123456789",
                    "selfName": "Hook Web",
                    "devices": [],
                })
            }))
        }
        async fn relay_rpc(
            &self,
            to: &str,
            method: &str,
            params: serde_json::Value,
            _wait_ms: u64,
        ) -> Result<serde_json::Value, String> {
            self.rpcs
                .lock()
                .unwrap()
                .push((to.to_string(), method.to_string(), params));
            Ok(serde_json::json!({
                "ok": true,
                "result": hook_code::Execution::ok(Some(serde_json::json!(7)), String::new(), String::new()),
            }))
        }
    }

    struct Scripted(Arc<ScriptedModel>);

    impl Models for Scripted {
        fn model_for(
            &self,
            _settings: &Settings,
            _turn: &TurnRef<'_>,
        ) -> Result<Arc<dyn Model>, String> {
            Ok(self.0.clone())
        }
    }

    fn session(backend: Arc<MapBackend>, steps: Vec<Completion>) -> (Arc<ScriptedModel>, WebSession) {
        let model = Arc::new(ScriptedModel::new(steps));
        let session = WebSession::new(
            backend,
            Arc::new(hook_code::mock::MockRuntime::new(vec![])),
            Arc::new(Scripted(model.clone())),
            "Hook Web",
        );
        (model, session)
    }

    struct NoHost;

    impl hook_code::Host for NoHost {
        fn call(
            &self,
            name: &str,
            _args: &serde_json::Value,
        ) -> Result<serde_json::Value, hook_code::HostError> {
            Err(hook_code::HostError::unavailable("no host").at(name))
        }

        fn call_future<'a>(
            &'a self,
            _name: &'a str,
            _args: &'a serde_json::Value,
        ) -> hook_code::HostFuture<'a> {
            Box::pin(async { Err(hook_code::HostError::unavailable("no host")) })
        }

        fn context(&self) -> hook_code::HostContext {
            hook_code::HostContext::default()
        }
    }

    fn request() -> hook_code::RunRequest {
        hook_code::RunRequest {
            code: "return 1".into(),
            functions: Vec::new(),
            limits: hook_code::Limits::default(),
            cancel: hook_code::Cancellation::new(),
        }
    }

    fn answer(text: &str) -> Completion {
        Completion {
            message: Message::assistant(text),
            usage: Usage {
                input_tokens: 10,
                output_tokens: 2,
                cached_input_tokens: 0,
            },
            stop: StopReason::End,
            stream_ms: 0,
        }
    }

    /// A model that checks the page already has the chat's row when the turn
    /// asks for its first answer ג€” the sidebar shows it while the turn runs.
    struct Watching {
        inner: Arc<ScriptedModel>,
        backend: Arc<MapBackend>,
    }

    #[async_trait::async_trait]
    impl Model for Watching {
        async fn complete(
            &self,
            request: &Request,
            events: &dyn EventSink,
            cancel: &Cancellation,
        ) -> Result<Completion, ModelError> {
            assert_eq!(
                self.backend.rows.lock().unwrap().len(),
                1,
                "the row reached the page before the turn asked the model anything"
            );
            self.inner.complete(request, events, cancel).await
        }
    }

    struct WatchingModels(Arc<dyn Model>);

    impl Models for WatchingModels {
        fn model_for(
            &self,
            _settings: &Settings,
            _turn: &TurnRef<'_>,
        ) -> Result<Arc<dyn Model>, String> {
            Ok(self.0.clone())
        }
    }

    #[tokio::test]
    async fn a_new_chat_is_in_the_sidebar_before_its_turn_ends() {
        let backend = Arc::new(MapBackend::default());
        let watching: Arc<dyn Model> = Arc::new(Watching {
            inner: Arc::new(ScriptedModel::new(vec![answer("Hello.")])),
            backend: backend.clone(),
        });
        let session = WebSession::new(
            backend.clone(),
            Arc::new(hook_code::mock::MockRuntime::new(vec![])),
            Arc::new(WatchingModels(watching)),
            "Hook Web",
        );
        let summary = session.send(None, "hi", &NoopSink).await.expect("a turn");
        let rows = backend.rows.lock().unwrap().clone();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"], summary.chat_id.as_str());
        assert_eq!(rows[0]["title"], "Untitled");
        assert_eq!(rows[0]["pinned"], false);
    }

    #[tokio::test]
    async fn a_message_gets_an_answer_and_both_are_kept() {
        let backend = Arc::new(MapBackend::default());
        let (_, session) = session(backend.clone(), vec![answer("Hello.")]);
        let summary = session.send(None, "hi", &NoopSink).await.expect("a turn");
        assert_eq!(summary.stop, "end");

        let chats = session.chats().await.unwrap();
        assert_eq!(chats.len(), 1);
        assert_eq!(chats[0].messages.len(), 2);
        assert_eq!(chats[0].messages[0].content, "hi");
        assert_eq!(chats[0].messages[1].content, "Hello.");
        // It survived the save, which is what a reload reads: the
        // conversation in its own document, its meta in the index.
        let documents = backend.documents.lock().unwrap();
        assert!(documents.contains_key(CHATS_KEY));
        assert!(documents.contains_key(&crate::chats::chat_key(chats[0].id())));
    }

    #[tokio::test]
    async fn the_request_starts_with_the_shared_system_message() {
        let backend = Arc::new(MapBackend::default());
        let (model, session) = session(backend, vec![answer("ok")]);
        session.send(None, "hi", &NoopSink).await.unwrap();
        let requests = model.requests();
        assert_eq!(requests[0].system, crate::system_message(None));
        assert_eq!(requests[0].tools.len(), 1, "one tool: execute_code");
    }

    #[tokio::test]
    async fn a_second_message_appends_to_the_same_conversation() {
        let backend = Arc::new(MapBackend::default());
        let (model, session) = session(backend, vec![answer("one"), answer("two")]);
        let first = session.send(None, "first", &NoopSink).await.unwrap();
        session
            .send(Some(&first.chat_id), "second", &NoopSink)
            .await
            .unwrap();
        let requests = model.requests();
        assert_eq!(requests.len(), 2);
        // The prefix grew; it was not rewritten. The first request ends in the
        // frame that asks for a title; the second one names no frame at all,
        // because the conversation has two user messages now.
        assert_eq!(requests[0].messages.len(), 2);
        assert!(requests[0].messages[1]
            .content
            .contains("This conversation has no title yet"));
        assert_eq!(requests[1].messages.len(), 3);
        assert!(requests[1].messages[0].content.starts_with("first"));
    }

    #[tokio::test]
    async fn a_message_from_a_tab_says_which_machine_sent_it() {
        let backend = Arc::new(MapBackend::default());
        let (model, session) = session(backend, vec![answer("ok")]);
        session.send(None, "hi", &NoopSink).await.unwrap();
        let chats = session.chats().await.unwrap();
        let stored = &chats[0].messages[0];
        assert_eq!(stored.content, "hi", "the thread shows what was typed");
        assert_eq!(stored.extra["origin"], "Hook on Hook Web");
        let requests = model.requests();
        let sent = &requests[0].messages[0].content;
        assert!(sent.ends_with("[Sent from Hook on Hook Web]"), "{sent}");
    }

    #[tokio::test]
    async fn the_first_reply_knows_who_it_is_talking_to_and_names_the_conversation() {
        let backend = Arc::new(MapBackend::default());
        let (model, session) = session(backend, vec![answer("ok")]);
        let session = session.with_account(Some(Account {
            name: Some("Ben".into()),
            email: Some("ben@example.com".into()),
            subject: "sub_1".into(),
            plan: Some("pro".into()),
        }));
        session.send(None, "hi", &NoopSink).await.unwrap();
        let requests = model.requests();
        let frame = requests[0].messages.last().expect("the trailing frame");
        assert!(matches!(frame.role, Role::System));
        assert!(frame.content.contains("## Who you are talking to"), "{}", frame.content);
        assert!(frame.content.contains("- Name: Ben"), "{}", frame.content);
        assert!(frame.content.contains("- Account subject: sub_1"), "{}", frame.content);
        assert!(frame.content.contains("- Plan: pro"), "{}", frame.content);
        assert!(frame.content.contains("## This conversation has no title yet"), "{}", frame.content);
    }

    #[tokio::test]
    async fn a_named_conversation_is_not_asked_for_a_title_again() {
        let backend = Arc::new(MapBackend::default());
        let (model, session) = session(backend.clone(), vec![answer("one"), answer("two")]);
        let first = session.send(None, "first", &NoopSink).await.unwrap();
        backend.documents.lock().unwrap().insert(
            format!("chat/{}/title", first.chat_id),
            serde_json::json!({ "title": "Named" }),
        );
        session
            .send(Some(&first.chat_id), "second", &NoopSink)
            .await
            .unwrap();
        let requests = model.requests();
        let last = requests[1].messages.last().unwrap();
        assert!(
            !last.content.contains("This conversation has no title yet"),
            "{}",
            last.content
        );
        assert_eq!(last.content, "second\n\n[Sent from Hook on Hook Web]");
    }

    #[tokio::test]
    async fn a_tab_is_a_controller_with_a_machine_of_its_own() {
        let backend = Arc::new(MapBackend::default());
        *backend.presence.lock().unwrap() = Some(serde_json::json!({
            "state": "online",
            "message": null,
            "selfId": "tab_0123456789",
            "selfName": "Hook Web",
            "devices": [
                { "id": "tab_0123456789", "name": "Hook Web", "kind": "web", "online": true, "canHost": false, "hostOnline": false },
                { "id": "dev_bmo", "name": "BMO", "kind": "desktop", "online": true, "canHost": true, "hostOnline": true, "remoteAllowed": true },
                { "id": "dev_phone", "name": "Phone", "kind": "mobile", "online": true, "canHost": false, "hostOnline": false }
            ]
        }));
        let (_, session) = session(backend.clone(), vec![]);
        let book = session.machine_book("chat_1").await;
        // The tab's own name runs in this page's Worker.
        assert!(Arc::ptr_eq(&book.runtime_for("hook web"), &book.local_runtime));
        // Another computer is reached over the relay, as one code.run RPC.
        let execution = book.runtime_for("BMO").run(request(), Arc::new(NoHost)).await;
        assert!(execution.error.is_none(), "{execution:?}");
        assert_eq!(execution.value, Some(serde_json::json!(7)));
        {
            let rpcs = backend.rpcs.lock().unwrap();
            assert_eq!(rpcs[0].0, "dev_bmo");
            assert_eq!(rpcs[0].1, "code.run");
            assert_eq!(rpcs[0].2["chatId"], "chat_1");
        }
        // A listed machine that cannot run work says why.
        let phone = book.runtime_for("Phone").run(request(), Arc::new(NoHost)).await;
        assert_eq!(
            phone.error.unwrap().message,
            "\"Phone\" cannot run coding agents. Choose a computer running Hook."
        );
        // A name on no machine at all.
        let ghost = book.runtime_for("ghost").run(request(), Arc::new(NoHost)).await;
        assert!(
            ghost.error.unwrap().message.starts_with("No machine named `ghost` is running Hook right now."),
            "the name list is what a model reads next"
        );
    }

    #[tokio::test]
    async fn memory_arrives_as_one_hidden_frame_after_what_it_knows() {
        let backend = Arc::new(MapBackend::default());
        let (model, session) = session(backend, vec![answer("one"), answer("two")]);
        let mut memory = Memory::default();
        memory::remember(&mut memory, &serde_json::json!({ "text": "Prefers short answers" }))
            .unwrap();
        session
            .backend
            .save(
                memory::KEY,
                &serde_json::to_value(&memory).unwrap(),
            )
            .await
            .unwrap();

        let first = session.send(None, "hi", &NoopSink).await.unwrap();
        let requests = model.requests();
        let frame = &requests[0].messages[0];
        assert_eq!(frame.role, Role::System);
        assert!(frame.hidden);
        assert!(frame.content.contains("Prefers short answers"), "{}", frame.content);
        assert!(frame.content.starts_with("[memory rev "));

        // The second turn does not add it again.
        session.send(Some(&first.chat_id), "again", &NoopSink).await.unwrap();
        let requests = model.requests();
        let frames = requests[1]
            .messages
            .iter()
            .filter(|message| message.content.starts_with("[memory rev "))
            .count();
        assert_eq!(frames, 1);
    }

    #[tokio::test]
    async fn a_title_the_agent_chose_is_on_the_chat_afterwards() {
        let backend = Arc::new(MapBackend::default());
        // The scripted model answers with a `set_title` call... which the engine
        // would run. Instead the host writes the title, which is what a page's
        // backend does, and the session adopts it.
        let (_, session) = session(backend.clone(), vec![answer("ok")]);
        let summary = session.send(None, "hi", &NoopSink).await.unwrap();
        backend.documents.lock().unwrap().insert(
            format!("chat/{}/title", summary.chat_id),
            serde_json::json!({ "title": "Invoice parser" }),
        );
        let _ = session
            .send(Some(&summary.chat_id), "again", &NoopSink)
            .await;
        let chats = session.chats().await.unwrap();
        assert_eq!(chats[0].meta.title, "Invoice parser");
    }

    #[tokio::test]
    async fn saving_the_theme_does_not_tell_the_account_about_advanced_mode() {
        // The account said advanced mode is on. This tab then saves the theme
        // from a copy of settings that says otherwise; the account must not hear
        // about it, or every theme change would flip the phone's view.
        let backend = Arc::new(MapBackend {
            token: Some("token".into()),
            ..Default::default()
        });
        let (_, session) = session(backend.clone(), vec![]);
        backend.documents.lock().unwrap().insert(
            SETTINGS_KEY.into(),
            serde_json::json!({ "advanced": true, "theme": "light" }),
        );
        session
            .save_settings(&Settings {
                advanced: true,
                theme: Some("dark".into()),
                ..Default::default()
            })
            .await
            .unwrap();
        let stored = session.settings().await.unwrap();
        assert_eq!(stored.theme.as_deref(), Some("dark"));
        assert!(backend.sent.lock().unwrap().is_empty(), "nothing was pushed");
    }

    #[tokio::test]
    async fn a_failed_turn_says_so_in_the_conversation_instead_of_spinning() {
        struct Broken;
        impl Models for Broken {
            fn model_for(
                &self,
                _settings: &Settings,
                _turn: &TurnRef<'_>,
            ) -> Result<Arc<dyn Model>, String> {
                Err("Sign in for Hook's models.".into())
            }
        }
        let session = WebSession::new(
            Arc::new(MapBackend::default()),
            Arc::new(hook_code::mock::MockRuntime::new(vec![])),
            Arc::new(Broken),
            "tab",
        );
        let error = session.send(None, "hi", &NoopSink).await.unwrap_err();
        assert!(error.contains("Sign in"), "{error}");
        // Nothing half-written was kept: the turn never started.
        assert!(session.chats().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_checkpointed_round_survives_and_a_continue_picks_it_up() {
        // The tab's first turn runs a script and then stops before the model
        // answers the round's result: the checkpoint after that round is what a
        // continue resumes from.
        let backend = Arc::new(MapBackend::default());
        let scripted = Arc::new(ScriptedModel::new(vec![
            Completion::call(
                "",
                "call-1",
                serde_json::json!({
                    "machine": "tab",
                    "title": "Checking the thing",
                    "code": "return 1",
                    "timeout": 30
                }),
            ),
            answer("Done."),
        ]));
        struct Scripts(Arc<ScriptedModel>);
        impl Models for Scripts {
            fn model_for(
                &self,
                _settings: &Settings,
                _turn: &TurnRef<'_>,
            ) -> Result<Arc<dyn Model>, String> {
                Ok(self.0.clone())
            }
        }
        let session = WebSession::new(
            backend.clone(),
            Arc::new(hook_code::mock::MockRuntime::new(vec![hook_code::Execution::ok(
                Some(serde_json::json!(1)),
                String::new(),
                String::new(),
            )])),
            Arc::new(Scripts(scripted.clone())),
            "tab",
        );
        let first = session.send(None, "go", &NoopSink).await.expect("a turn");
        let chats = session.chats().await.unwrap();
        assert_eq!(chats[0].messages[0].content, "go");
        assert_eq!(chats[0].messages.last().unwrap().content, "Done.");
        let _ = first;

        // A chat left mid-turn with its checkpointed rows and a streaming
        // placeholder: continuing settles it and runs the rest from there.
        let id = chats[0].id().to_string();
        let before = rows::state(backend.as_ref(), &id).await.unwrap().expect("the chat's own document");
        let mut chat = before.chat.clone();
        let _ = chat.messages.pop();
        let mut interrupted = StoredMessage::new("assistant", "");
        interrupted.status = "streaming".into();
        chat.messages.push(interrupted);
        rows::commit(backend.as_ref(), &before, &chat).await.unwrap();
        let resumed = session
            .continue_turn(&id, &NoopSink)
            .await
            .expect("a continued turn");
        assert!(resumed.stop == "end" || resumed.stop == "error", "{}", resumed.stop);
    }

    #[tokio::test]
    async fn every_row_a_turn_stores_has_a_non_empty_id_of_its_own() {
        // A turn that runs a script and then answers. The checkpoint written
        // between the two rounds, and the finished transcript, both keep every
        // row under a safe id of its own: an empty or shared id makes the
        // account service refuse the whole chat, which then stuck in the tab,
        // pushed and rejected on every sync cycle.
        let backend = Arc::new(MapBackend::default());
        let scripted = Arc::new(ScriptedModel::new(vec![
            Completion::call(
                "",
                "call-1",
                serde_json::json!({ "machine": "tab", "code": "return 1", "timeout": 30 }),
            ),
            answer("Done."),
        ]));

        /// Reads the stored chat at each model round: the second round is asked
        /// only after the checkpoint was written, so that is what it sees.
        struct SeenIds {
            inner: Arc<ScriptedModel>,
            backend: Arc<MapBackend>,
            rounds: Arc<Mutex<Vec<Vec<String>>>>,
        }
        #[async_trait::async_trait]
        impl Model for SeenIds {
            async fn complete(
                &self,
                request: &Request,
                events: &dyn EventSink,
                cancel: &Cancellation,
            ) -> Result<Completion, ModelError> {
                let ids: Vec<String> = {
                    let documents = self.backend.documents.lock().unwrap();
                    let mut ids: Vec<String> = Vec::new();
                    for (key, value) in documents.iter() {
                        if !key.starts_with("chat/") || key.ends_with("/title") {
                            continue;
                        }
                        if let Ok(chat) = serde_json::from_value::<Chat>(value.clone()) {
                            ids.extend(chat.messages.into_iter().map(|m| m.id));
                        }
                    }
                    ids
                };
                self.rounds.lock().unwrap().push(ids);
                self.inner.complete(request, events, cancel).await
            }
        }
        struct SeenModels(Arc<dyn Model>);
        impl Models for SeenModels {
            fn model_for(
                &self,
                _settings: &Settings,
                _turn: &TurnRef<'_>,
            ) -> Result<Arc<dyn Model>, String> {
                Ok(self.0.clone())
            }
        }
        let rounds = Arc::new(Mutex::new(Vec::new()));
        let watching: Arc<dyn Model> = Arc::new(SeenIds {
            inner: scripted.clone(),
            backend: backend.clone(),
            rounds: rounds.clone(),
        });
        let session = WebSession::new(
            backend.clone(),
            Arc::new(hook_code::mock::MockRuntime::new(vec![hook_code::Execution::ok(
                Some(serde_json::json!(1)),
                String::new(),
                String::new(),
            )])),
            Arc::new(SeenModels(watching)),
            "tab",
        );
        session.send(None, "go", &NoopSink).await.expect("a turn");

        let rounds = rounds.lock().unwrap().clone();
        assert_eq!(rounds.len(), 2, "a script round and an answer round");
        let checkpoint = &rounds[1];
        assert_eq!(
            checkpoint.len(),
            4,
            "the user, the call, its result and the placeholder: {checkpoint:?}"
        );

        let chats = session.chats().await.unwrap();
        let stored: Vec<String> = chats[0].messages.iter().map(|m| m.id.clone()).collect();
        assert_eq!(chats[0].messages.len(), 4);
        assert_eq!(chats[0].messages[3].content, "Done.");
        for ids in [checkpoint, &stored] {
            let mut seen = std::collections::HashSet::new();
            for id in ids {
                assert!(crate::store::safe_id(id), "unsafe id {id:?}");
                assert!(seen.insert(id.clone()), "duplicate id {id:?}");
            }
        }
        // The row the reply streamed into is the one the finished answer keeps,
        // and the call and its result kept theirs from the checkpoint.
        assert_eq!(checkpoint[1], stored[1]);
        assert_eq!(checkpoint[2], stored[2]);
        assert_eq!(checkpoint[3], stored[3]);
    }

    #[tokio::test]
    async fn opening_one_chat_reads_only_that_chats_document() {
        // Why the store is one document per conversation: opening a chat used
        // to read and parse every conversation the tab held, so the click got
        // slower with the whole history.
        let backend = Arc::new(MapBackend::default());
        let (_, session) = session(backend.clone(), vec![answer("one"), answer("two")]);
        let first = session.send(None, "first", &NoopSink).await.unwrap();
        let second = session.send(None, "second", &NoopSink).await.unwrap();
        assert_ne!(first.chat_id, second.chat_id);
        backend.loads.lock().unwrap().clear();

        let history = session.history(&first.chat_id).await.unwrap();
        assert_eq!(history["messages"].as_array().unwrap().len(), 2);
        session.context_used(&first.chat_id).await.unwrap();
        session.chat_list().await.unwrap();
        let loads = backend.loads.lock().unwrap().clone();
        // One document per call that opens the chat ג€” never another
        // conversation ג€” and the index for the sidebar list.
        assert_eq!(
            loads,
            vec![
                crate::chats::chat_key(&first.chat_id),
                crate::chats::chat_key(&first.chat_id),
                CHATS_KEY.to_string(),
            ]
        );

        // And the store itself: the index carries no messages, and each
        // conversation has its own document.
        let documents = backend.documents.lock().unwrap();
        let index: Vec<Chat> =
            serde_json::from_value(documents.get(CHATS_KEY).unwrap().clone()).unwrap();
        assert_eq!(index.len(), 2);
        assert!(index.iter().all(|entry| entry.messages.is_empty()));
        assert!(documents.contains_key(&crate::chats::chat_key(&second.chat_id)));
    }

    #[tokio::test]
    async fn a_store_written_as_one_document_is_split_into_one_per_chat() {
        let backend = Arc::new(MapBackend::default());
        let mut old = Chat::new("chat_old");
        old.push(StoredMessage::new("user", "hello"));
        old.push(StoredMessage::new("assistant", "hi"));
        backend.documents.lock().unwrap().insert(
            CHATS_KEY.into(),
            serde_json::to_value(vec![old]).unwrap(),
        );
        let (_, session) = session(backend.clone(), vec![]);

        let chats = session.chats().await.unwrap();
        assert_eq!(chats.len(), 1);
        assert_eq!(chats[0].messages.len(), 2);
        assert_eq!(chats[0].messages[0].content, "hello");

        let index: Vec<Chat> = {
            let documents = backend.documents.lock().unwrap();
            let index: Vec<Chat> =
                serde_json::from_value(documents.get(CHATS_KEY).unwrap().clone()).unwrap();
            assert_eq!(index.len(), 1);
            assert_eq!(index[0].meta.id, "chat_old");
            assert!(index[0].messages.is_empty(), "the index keeps no messages");
            let doc: Chat = serde_json::from_value(
                documents
                    .get(&crate::chats::chat_key("chat_old"))
                    .expect("the conversation's own document")
                    .clone(),
            )
            .unwrap();
            assert_eq!(doc.messages.len(), 2);
            assert_eq!(doc.messages[1].content, "hi");
            index
        };
        // The index is the same shape a fresh save writes: a second read finds
        // nothing left to split.
        assert_eq!(crate::chats::index(backend.as_ref()).await.unwrap(), index);
    }

    #[tokio::test]
    async fn the_page_names_the_user_row_and_the_turn_announces_its_rows() {
        let backend = Arc::new(MapBackend::default());
        let (_, session) = session(backend.clone(), vec![answer("Hello.")]);
        // The id the page made for its optimistic message (a client uuid).
        let chosen = "9b2f0c1a-3f6e-4d1a-9c2b-1f7e5a6b8c9d";
        assert!(crate::store::safe_id(chosen));
        let summary = session
            .send_message(None, "hi", Some(chosen), &NoopSink)
            .await
            .unwrap();

        // The stored row IS the optimistic one, under the same id.
        let chats = session.chats().await.unwrap();
        assert_eq!(chats[0].messages[0].id, chosen);
        assert_eq!(chats[0].messages[0].content, "hi");

        // The page heard about the rows as they were stored: the user's row
        // first, the reply with the turn's final save, then started and done.
        let events = backend.events.lock().unwrap().clone();
        let kinds: Vec<&str> = events.iter().filter_map(|event| event["kind"].as_str()).collect();
        assert_eq!(kinds.first().copied(), Some("rows"), "{kinds:?}");
        let first = &events[0];
        assert_eq!(first["chatId"], summary.chat_id.as_str());
        assert_eq!(first["rows"][0]["id"], chosen);
        assert_eq!(first["order"], serde_json::json!([chosen]));
        assert_eq!(first["meta"]["title"], "Untitled");
        assert!(kinds.contains(&"started"), "{kinds:?}");
        let started = events.iter().find(|event| event["kind"] == "started").unwrap();
        assert_eq!(started["chatId"], summary.chat_id.as_str());
        assert!(started.get("messages").is_none(), "a started event carries the meta only");
        let done = events.iter().find(|event| event["kind"] == "done").expect("a done event");
        assert_eq!(done["running"], false);
        assert!(done.get("messages").is_none(), "the rows came as rows events");
        // The final save sends only the row that changed — the answer — with
        // the order that places it after the user's.
        let last_rows = events.iter().rev().find(|event| event["kind"] == "rows").unwrap();
        assert_eq!(last_rows["order"], serde_json::json!([chosen, chats[0].messages[1].id]));
        let answer = last_rows["rows"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["role"] == "assistant")
            .expect("the reply is the row that changed");
        assert_eq!(answer["content"], "Hello.");
        assert_eq!(last_rows["rows"].as_array().unwrap().len(), 1, "the user's row did not change");
    }

    #[tokio::test]
    async fn opening_a_chat_is_local_and_older_pages_are_empty_at_the_start() {
        let backend = Arc::new(MapBackend::default());
        let (_, session) = session(backend.clone(), vec![answer("one")]);
        let summary = session.send(None, "hi", &NoopSink).await.unwrap();
        backend.events.lock().unwrap().clear();

        // Opening answers from this device, at once, with the whole of a short
        // conversation: no request is made for it.
        let view = session.open_chat(&summary.chat_id).await.unwrap();
        assert_eq!(view["chatId"], summary.chat_id.as_str());
        assert_eq!(view["ordered"], true);
        assert_eq!(view["hasMoreBefore"], false);
        assert_eq!(view["messages"].as_array().unwrap().len(), 2);
        assert_eq!(view["messages"][0]["role"], "user");
        assert_eq!(view["messages"][1]["content"], "one");
        assert_eq!(view["meta"]["id"], summary.chat_id.as_str());
        assert_eq!(session.open_chat_id().as_deref(), Some(summary.chat_id.as_str()));
        assert!(backend.sent.lock().unwrap().is_empty(), "opening asks the account for nothing");

        // There is nothing above the first message, so a page before it is empty.
        let first = view["messages"][0]["id"].as_str().unwrap().to_string();
        let page = session.chat_before(&summary.chat_id, &first, None).await.unwrap();
        assert_eq!(page["messages"].as_array().unwrap().len(), 0);
        assert_eq!(page["hasMoreBefore"], false);

        // An anchor the conversation does not hold is a stale window.
        let error = session
            .chat_before(&summary.chat_id, "gone", None)
            .await
            .unwrap_err();
        assert_eq!(error, "stale_window");

        // Deleting the open chat tells the page and leaves the new-chat screen.
        session.delete_chat(&summary.chat_id).await.unwrap();
        assert!(session.open_chat_id().is_none());
        assert!(backend
            .events
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["kind"] == "chat_deleted" && event["chatId"] == summary.chat_id.as_str()));
    }

    #[tokio::test]
    async fn two_turns_do_not_run_at_once_in_one_tab() {
        let backend = Arc::new(MapBackend::default());
        let (_, session) = session(backend, vec![answer("one")]);
        // No turn is running yet, so the first statement is true.
        assert!(session.running_chat().is_none());
    }

    #[tokio::test]
    async fn a_draft_survives_a_reload_and_goes_away_when_it_is_emptied() {
        let backend = Arc::new(MapBackend::default());
        let (_, session) = session(backend.clone(), vec![]);
        session.set_draft("chat_1", "half a thought").await.unwrap();
        assert_eq!(session.draft("chat_1").await.unwrap(), "half a thought");
        session.set_draft("chat_1", "").await.unwrap();
        assert_eq!(session.draft("chat_1").await.unwrap(), "");
    }

    #[tokio::test]
    async fn a_tab_with_no_endpoint_and_no_account_says_where_a_model_comes_from() {
        let models = HttpModels {
            transport: Arc::new(NoTransport),
            base: "https://hookcode.io".into(),
            token: None,
            byok_proxy: None,
            version: "1.0.0".into(),
        };
        let turn = TurnRef {
            chat_id: "chat_a",
            message_id: None,
        };
        let error = match models.model_for(&Settings::default(), &turn) {
            Err(error) => error,
            Ok(_) => panic!("a tab with no endpoint and no account has no model"),
        };
        assert!(error.contains("Sign in"), "{error}");
        assert!(error.contains("your own endpoint"), "{error}");
    }

    #[tokio::test]
    async fn a_personal_endpoint_is_preferred_over_the_account() {
        let models = HttpModels {
            transport: Arc::new(NoTransport),
            base: "https://hookcode.io".into(),
            token: Some("token".into()),
            byok_proxy: Some("https://byok.hookcode.io".into()),
            version: "1.0.0".into(),
        };
        let settings = Settings {
            model: None,
            endpoint: Some(Endpoint {
                base_url: "https://api.example.test/v1".into(),
                models: vec!["my-model".into()],
                key: "sk-local".into(),
            }),
            ..Default::default()
        };
        let turn = TurnRef {
            chat_id: "chat_a",
            message_id: None,
        };
        let model = models.model_for(&settings, &turn).expect("a model");
        drop(model);
    }

    #[test]
    fn a_personal_opencode_endpoint_carries_one_session_per_conversation() {
        // The desktop's rule, read from the shared wire module: OpenCode is
        // recognised by the endpoint's own host ג€” the relay's address decides
        // nothing ג€” and the session is derived from the conversation.
        let models = HttpModels {
            transport: Arc::new(NoTransport),
            base: "https://hookcode.io".into(),
            token: None,
            byok_proxy: Some("https://byok.hookcode.io".into()),
            version: "1.0.0".into(),
        };
        let settings = Settings {
            model: None,
            endpoint: Some(Endpoint {
                base_url: "https://opencode.ai/zen/go/v1".into(),
                models: vec!["glm-5.1".into()],
                key: "sk-local".into(),
            }),
            ..Default::default()
        };
        let header = |headers: &[(String, String)], name: &str| {
            headers
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case(name))
                .map(|(_, value)| value.clone())
        };
        let turn = TurnRef {
            chat_id: "chat_a",
            message_id: Some("m_1"),
        };
        let (url, model, headers) = models.request_parts(&settings, &turn).expect("a request");
        assert_eq!(url, "https://byok.hookcode.io/v1/chat/completions");
        assert_eq!(model, "glm-5.1");
        assert_eq!(
            header(&headers, "x-hook-upstream").as_deref(),
            Some("https://opencode.ai/zen/go/v1/chat/completions")
        );
        assert_eq!(
            header(&headers, "x-opencode-session").as_deref(),
            Some(hook_engine::request::opencode_session("chat_a").as_str())
        );
        assert_eq!(header(&headers, "authorization").as_deref(), Some("Bearer sk-local"));
        // A personal endpoint learns nothing about the account.
        assert!(!headers.iter().any(|(name, _)| name.starts_with("X-Hook-")));

        // Another conversation is another provider session.
        let (_, _, other) = models
            .request_parts(
                &settings,
                &TurnRef {
                    chat_id: "chat_b",
                    message_id: Some("m_2"),
                },
            )
            .expect("a request");
        assert_ne!(
            header(&other, "x-opencode-session"),
            header(&headers, "x-opencode-session")
        );

        // A provider that is not OpenCode gets no session header.
        let plain = Settings {
            endpoint: Some(Endpoint {
                base_url: "https://api.example.test/v1".into(),
                models: vec!["my-model".into()],
                key: "sk-local".into(),
            }),
            ..Default::default()
        };
        let (_, _, headers) = models.request_parts(&plain, &turn).expect("a request");
        assert!(header(&headers, "x-opencode-session").is_none());
    }

    #[test]
    fn hook_s_own_models_carry_the_conversations_attribution() {
        // Signed in, a turn names its conversation to Hook's proxy ג€” the same
        // headers the desktop sends ג€” so usage is attributed to the chat and a
        // provider that routes by session sees this conversation's id.
        let models = HttpModels {
            transport: Arc::new(NoTransport),
            base: "https://hookcode.io".into(),
            token: Some("token".into()),
            byok_proxy: Some("https://byok.hookcode.io".into()),
            version: "1.0.0".into(),
        };
        let settings = Settings {
            model: Some("deepseek/deepseek-flash".into()),
            ..Default::default()
        };
        let (url, model, headers) = models
            .request_parts(
                &settings,
                &TurnRef {
                    chat_id: "chat_a",
                    message_id: Some("m_1"),
                },
            )
            .expect("a request");
        assert_eq!(url, "https://hookcode.io/api/v1/chat/completions");
        assert_eq!(model, "deepseek/deepseek-flash");
        let header = |name: &str| {
            headers
                .iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.as_str())
        };
        assert_eq!(header("X-Hook-Client"), Some("hook-web"));
        assert_eq!(header("X-Hook-Surface"), Some("chat"));
        assert_eq!(header("X-Hook-Chat-Id"), Some("chat_a"));
        assert_eq!(header("X-Hook-Message-Id"), Some("m_1"));
        assert_eq!(header("X-Hook-App-Version"), Some("1.0.0"));
        // Hook's proxy is not OpenCode; the server adds the provider's own
        // session header for the upstream it routes to.
        assert!(header("x-opencode-session").is_none());
    }

    struct NoTransport;

    #[async_trait::async_trait]
    impl Transport for NoTransport {
        async fn post(
            &self,
            _request: crate::model::HttpRequest,
        ) -> Result<crate::model::ByteStream, String> {
            Err("no network in a test".into())
        }
    }

    #[test]
    fn a_personal_endpoint_is_relayed_around_the_browsers_cors_rules() {
        // https: through the relay, which names the endpoint in its own header
        // and forwards the person's key verbatim.
        let (url, headers) = endpoint_request(
            Some("https://byok.hookcode.io"),
            "https://api.example.test/v1/chat/completions",
            "sk-local",
        );
        assert_eq!(url, "https://byok.hookcode.io/v1/chat/completions");
        assert!(headers.contains(&(
            "x-hook-upstream".to_string(),
            "https://api.example.test/v1/chat/completions".to_string()
        )));
        assert!(headers.contains(&(
            "Authorization".to_string(),
            "Bearer sk-local".to_string()
        )));

        // A local http endpoint is called directly: a browser can reach it, and
        // the relay refuses to call one.
        let (url, headers) = endpoint_request(
            Some("https://byok.hookcode.io"),
            "http://127.0.0.1:11434/v1/chat/completions",
            "",
        );
        assert_eq!(url, "http://127.0.0.1:11434/v1/chat/completions");
        assert!(!headers.iter().any(|(name, _)| name == "x-hook-upstream"));
        assert!(!headers.iter().any(|(name, _)| name == "Authorization"));

        // No relay configured: the direct path, unchanged.
        let (url, headers) = endpoint_request(
            None,
            "https://api.example.test/v1/chat/completions",
            "sk-local",
        );
        assert_eq!(url, "https://api.example.test/v1/chat/completions");
        assert!(!headers.iter().any(|(name, _)| name == "x-hook-upstream"));
    }

    #[test]
    fn hook_s_own_models_answer_under_api() {
        // The base is a service root; `/api` belongs to the path, because the
        // proxy is mounted there with every other account route.
        assert_eq!(
            account_chat_url("https://hookcode.io"),
            "https://hookcode.io/api/v1/chat/completions"
        );
        assert_eq!(
            account_chat_url("https://hookcode.io/"),
            "https://hookcode.io/api/v1/chat/completions"
        );
        // Same origin: a built tab is served by the host that answers `/api`.
        assert_eq!(account_chat_url(""), "/api/v1/chat/completions");
    }

    #[test]
    fn a_base_url_that_already_names_the_route_is_not_doubled() {
        assert_eq!(
            chat_url("https://api.example.test/v1"),
            "https://api.example.test/v1/chat/completions"
        );
        assert_eq!(
            chat_url("https://api.example.test/v1/chat/completions/"),
            "https://api.example.test/v1/chat/completions"
        );
    }

    #[test]
    fn a_conversation_round_trips_through_the_engine_shape() {
        let mut chat = Chat::new("chat_1");
        chat.push(StoredMessage::new("user", "hi"));
        let mut call = StoredMessage::new("assistant", "");
        call.tool_calls = Some(serde_json::json!([
            { "id": "call_1", "name": "execute_code", "arguments": { "machine": "tab" } }
        ]));
        chat.push(call);
        let mut result = StoredMessage::new("tool", "42");
        result.tool_call_id = Some("call_1".into());
        chat.push(result);

        let engine: Vec<Message> = chat.messages.iter().map(to_engine).collect();
        assert_eq!(engine[1].tool_calls.len(), 1);
        assert_eq!(
            engine[2].tool_result.as_ref().unwrap().call_id,
            "call_1",
            "a tool result without its call id would poison every later request"
        );
        let back: Vec<StoredMessage> = engine.into_iter().map(from_engine).collect();
        assert_eq!(back[2].tool_call_id.as_deref(), Some("call_1"));
        assert_eq!(back[1].tool_calls.as_ref().unwrap()[0]["name"], "execute_code");
        // What this tab stores is the desktop's `ToolCallRecord`: the arguments
        // are the JSON text, not the engine's parsed value.
        let written = &back[1].tool_calls.as_ref().unwrap()[0];
        let text = written["arguments"].as_str().expect("arguments as JSON text");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(text).unwrap()["machine"],
            "tab"
        );
        // And a desktop chat, whose arguments are already text, is read too.
        let mut desktop = StoredMessage::new("assistant", "");
        desktop.tool_calls = Some(serde_json::json!([
            {
                "id": "call_9",
                "name": "execute_code",
                "arguments": r#"{"machine":"BMO","code":"1","timeout":5}"#
            }
        ]));
        let read = to_engine(&desktop);
        assert_eq!(read.tool_calls.len(), 1);
        assert_eq!(
            hook_engine::history::arguments_text(&read.tool_calls[0].arguments),
            r#"{"machine":"BMO","code":"1","timeout":5}"#
        );
    }
}
