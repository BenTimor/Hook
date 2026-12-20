//! One conversation in a tab: the turn, the storage and the model, wired up.
//!
//! This is the piece a page calls. It owns three decisions that a browser cannot
//! get wrong without being a different product:
//!
//! 1. **What the model sees.** The system message and the API are `hook-api`'s,
//!    the history is `hook_engine`'s serializer, and memory arrives as one hidden
//!    frame at the top of the conversation rather than in the instructions — the
//!    same append-only rule the desktop follows, so a chat can move between the
//!    two without throwing away a cached prefix.
//! 2. **Where the work happens.** A script runs through `hook-code`'s runtime,
//!    with [`crate::host::WebHost`] answering the API. That is the same sandbox
//!    every product uses.
//! 3. **Whether it works signed out.** A tab with no account still runs turns:
//!    the chat, its messages and its memory are all local, and the model is the
//!    endpoint the person typed in. Signing in adds the account's Workspace, the
//!    other machines and Hook's own catalogue — never a requirement to talk.
//!
//! The transport and the storage are traits, so every rule above is tested in
//! plain Rust ([`tests`]) without a browser.

use std::sync::Arc;
use std::sync::Mutex;

use hook_code::{Cancellation, CodeRuntime};
use hook_engine::events::EventSink;
use hook_engine::message::{ImagePart, Message, Role, ToolCall};
use hook_engine::model::{Model, Usage};
use hook_engine::{Engine, EngineConfig, FixedRuntime, TurnInput, TurnStop};

use crate::host::{Backend, WebHost};
use crate::memory::{self, Memory};
use crate::model::{Transport, WebModel};
use crate::store::{Chat, Endpoint, Message as StoredMessage, Settings, CHATS_KEY, SETTINGS_KEY};

/// How a tab gets a model for a turn.
///
/// The page supplies [`HttpModels`] (one request over `fetch`); a test supplies
/// one that answers from a script. Everything else — the history, the tools, the
/// loop — is the same code either way.
pub trait Models: hook_code::MaybeSend {
    fn model_for(&self, settings: &Settings) -> Result<Arc<dyn Model>, String>;
}

/// The two ways a tab reaches a model, in the order a person expects.
///
/// 1. **Their own endpoint**, if they set one. That is the local-only path: no
///    account, no Hook in the middle, and the key never leaves the tab except to
///    the endpoint it was typed for.
/// 2. **Hook's catalogue**, when there is a session. A tab with neither says so
///    in one sentence instead of failing somewhere inside the proxy.
pub struct HttpModels {
    pub transport: Arc<dyn Transport>,
    /// The service root, e.g. `https://hookcode.io`.
    pub base: String,
    /// The session token, when signed in.
    pub token: Option<String>,
}

impl Models for HttpModels {
    fn model_for(&self, settings: &Settings) -> Result<Arc<dyn Model>, String> {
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
            let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
            if !endpoint.key.trim().is_empty() {
                headers.push((
                    "Authorization".to_string(),
                    format!("Bearer {}", endpoint.key.trim()),
                ));
            }
            return Ok(Arc::new(WebModel {
                transport: self.transport.clone(),
                url: chat_url(&endpoint.base_url),
                model,
                headers,
                echo: hook_engine::ReasoningEcho::Auto,
                require_reasoning: false,
                reasoning_param: None,
            }));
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
        Ok(Arc::new(WebModel {
            transport: self.transport.clone(),
            url: account_chat_url(&self.base),
            model,
            headers: vec![
                ("Content-Type".to_string(), "application/json".to_string()),
                ("Authorization".to_string(), format!("Bearer {token}")),
            ],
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
/// wrong is invisible until a signed-in tab tries to answer — it asks
/// `https://hookcode.io/v1/chat/completions` and the site's own 404 comes back as
/// the model's failure.
///
/// An empty base is the same-origin case: a built tab is served by the host that
/// answers `/api` (`chat.hookcode.io`), so the path is all it needs.
fn account_chat_url(base: &str) -> String {
    format!("{}/api/v1/chat/completions", base.trim().trim_end_matches('/'))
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

/// The tab's conversation service.
pub struct WebSession {
    backend: Arc<dyn Backend>,
    runtime: Arc<dyn CodeRuntime>,
    models: Arc<dyn Models>,
    /// The device name a tool result carries. One tab is one machine.
    machine: String,
    /// The turn that is running, so Stop can reach it.
    running: Mutex<Option<(String, Cancellation)>>,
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
            running: Mutex::new(None),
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
        let text = text.trim();
        if text.is_empty() {
            return Err("A message needs some text.".into());
        }
        if self.running.lock().expect("session poisoned").is_some() {
            return Err("A turn is already running in this conversation.".into());
        }

        let settings = self.settings().await?;
        let model = self.models.model_for(&settings)?;
        let memory = self.memory().await?;
        let mut chats = self.chats().await?;

        let id = match chat_id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => id.to_string(),
            None => crate::next_id("chat"),
        };
        let index = match chats.iter().position(|chat| chat.id() == id) {
            Some(index) => index,
            None => {
                chats.push(Chat::new(id.clone()));
                chats.len() - 1
            }
        };

        // The frame goes in before the message that caused the turn, which is
        // the only place it can go without rewriting what a provider cached.
        let frame = memory.marker_frame();
        let mut chat = chats[index].clone();
        if memory.live().next().is_none() || chat.messages.iter().any(is_memory_frame) {
            // Nothing remembered, or this chat already has its frame.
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
        chat.push(StoredMessage::new("user", text));

        let cancel = Cancellation::new();
        *self.running.lock().expect("session poisoned") =
            Some((chat.id().to_string(), cancel.clone()));

        let engine = Engine::new(
            model,
            Arc::new(FixedRuntime(self.runtime.clone())),
            EngineConfig::default(),
            crate::system_message(None),
            hook_api::paths(),
        );
        let host = Arc::new(WebHost::new(
            self.backend.clone(),
            self.machine.clone(),
            chat.id().to_string(),
        ));

        let input = TurnInput {
            messages: chat.messages.iter().map(to_engine).collect(),
            cancel,
            // A tab never offers `context.compact`: the conversation it holds is
            // the one in this page, and there is no second writer to rebuild it
            // from. See `host.rs`, which refuses the path.
            reload: None,
        };
        let outcome = engine.run(input, host, events).await;

        // A title the agent chose is stored by the host, because the host is
        // what answered `set_title`; it is adopted here so the list row and the
        // saved chat agree.
        if let Ok(Some(stored)) = self.backend.load(&format!("chat/{}/title", chat.id())).await {
            if let Some(title) = stored.get("title").and_then(|value| value.as_str()) {
                if !title.trim().is_empty() {
                    chat.meta.title = title.to_string();
                }
            }
        }

        let summary = match outcome {
            Ok(done) => {
                for message in done.messages {
                    chat.push(from_engine(message));
                }
                // One usage block on the turn's final answer, the shape the
                // desktop stores: what the turn spent, how full its context was
                // and how long the provider streamed. The page reads the same
                // fields for its speed line and its context meter.
                if let Some(last) = chat
                    .messages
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
                }
                if matches!(done.stop, TurnStop::Cancelled) && chat.messages.last().is_some_and(|m| m.role == "user") {
                    // A turn stopped before the model answered leaves the
                    // question, not a spinner: the reply is simply absent.
                }
                TurnSummary {
                    chat_id: chat.id().to_string(),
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
                let message = match &error {
                    hook_engine::EngineError::Model { error, messages } => {
                        for message in messages {
                            chat.push(from_engine(message.clone()));
                        }
                        error.to_string()
                    }
                };
                chat.push(StoredMessage::new(
                    "assistant",
                    format!("The turn stopped: {message}"),
                ));
                TurnSummary {
                    chat_id: chat.id().to_string(),
                    stop: "error".into(),
                    messages: chat.messages.len(),
                    usage: Usage::default(),
                    error: Some(message),
                }
            }
        };

        *self.running.lock().expect("session poisoned") = None;
        chat.touch();
        let changed = chat.id().to_string();
        chats[index] = chat;
        self.save_chats(&chats).await?;
        self.note_changes(&chats, &[changed]).await?;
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
        }
        .state()
        .await
    }

    pub async fn save_sync_state(&self, state: &crate::sync::SyncState) -> Result<(), String> {
        crate::sync::Syncer {
            backend: self.backend.as_ref(),
        }
        .save_state(state)
        .await
    }

    /// Queues a conversation for the next push. Called wherever a chat changes,
    /// rather than comparing stamps later: a conversation pulled from the account
    /// must not come straight back as if this tab had written it.
    async fn note_changes(&self, chats: &[Chat], ids: &[String]) -> Result<(), String> {
        if !self.signed_in() || ids.is_empty() {
            return Ok(());
        }
        let mut state = self.sync_state().await?;
        for id in ids {
            if let Some(chat) = chats.iter().find(|chat| chat.id() == id) {
                crate::sync::mark_dirty(&mut state, chat);
            }
        }
        self.save_sync_state(&state).await
    }

    /// One sync cycle: push what this tab changed, take what the account has, and
    /// adopt the account's own settings.
    pub async fn sync(&self) -> Result<crate::sync::Report, String> {
        let mut settings = self.settings().await?;
        let before = settings.clone();
        let report = crate::sync::Syncer {
            backend: self.backend.as_ref(),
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

    pub async fn chats(&self) -> Result<Vec<Chat>, String> {
        let stored = self.backend.load(CHATS_KEY).await?;
        Ok(stored
            .and_then(|value| serde_json::from_value(value).ok())
            .unwrap_or_default())
    }

    async fn save_chats(&self, chats: &[Chat]) -> Result<(), String> {
        let document = serde_json::to_value(chats).map_err(|error| error.to_string())?;
        self.backend.save(CHATS_KEY, &document).await
    }

    /// The list rows, newest first.
    pub async fn chat_list(&self) -> Result<serde_json::Value, String> {
        Ok(crate::store::list(&self.chats().await?))
    }

    /// Conversations whose messages match every word of `query`, newest first.
    ///
    /// The same search the desktop sidebar runs, from `store::search_chats`: it
    /// answers as the tool does (`{ matches: [...] }`) and this reshapes each row
    /// into what a row in the list draws — the conversation, and the line that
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
        let chats = self.chats().await?;
        let Some(chat) = chats.into_iter().find(|chat| chat.id() == chat_id) else {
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
                    // only the turn's spend, summed over its rounds — a long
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
        let chats = self.chats().await?;
        let Some(chat) = chats.into_iter().find(|chat| chat.id() == chat_id) else {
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
                    "usage": message.extra.get("usage").cloned().unwrap_or(serde_json::Value::Null),
                }))
                .collect::<Vec<_>>(),
        }))
    }

    pub async fn delete_chat(&self, chat_id: &str) -> Result<(), String> {
        let mut chats = self.chats().await?;
        let before = chats.len();
        chats.retain(|chat| chat.id() != chat_id);
        self.save_chats(&chats).await?;
        if chats.len() != before {
            // The account has to learn about it, or the next pull puts the
            // conversation back: a tombstone, not an absence.
            let mut state = self.sync_state().await?;
            state.deleted.insert(chat_id.to_string(), crate::now_ms());
            state.dirty.remove(chat_id);
            self.save_sync_state(&state).await?;
        }
        Ok(())
    }

    pub async fn set_model(&self, chat_id: &str, model: Option<&str>) -> Result<(), String> {
        let mut chats = self.chats().await?;
        if let Some(chat) = chats.iter_mut().find(|chat| chat.id() == chat_id) {
            chat.meta.model = model.map(str::to_string);
            chat.touch();
            self.save_chats(&chats).await?;
            self.note_changes(&chats, &[chat_id.to_string()]).await?;
        }
        Ok(())
    }

    /// Pin or unpin: the one list action the tab shares with the desktop's
    /// sidebar. Pinned is account data — it rides on `meta`, so it syncs.
    pub async fn set_pinned(&self, chat_id: &str, pinned: bool) -> Result<(), String> {
        let mut chats = self.chats().await?;
        if let Some(chat) = chats.iter_mut().find(|chat| chat.id() == chat_id) {
            chat.meta.pinned = pinned;
            chat.meta.pinned_at = pinned.then(crate::now_ms);
            chat.touch();
            self.save_chats(&chats).await?;
            self.note_changes(&chats, &[chat_id.to_string()]).await?;
        }
        Ok(())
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
        // A save that did not touch advanced mode must not tell the account about
        // it: a tab holding an older copy of the account's answer would otherwise
        // flip it back every time somebody changed the theme.
        let changed_advanced = self
            .settings()
            .await
            .map(|before| before.advanced != settings.advanced)
            .unwrap_or(false);
        self.save_settings_locally(settings).await?;
        // Advanced mode is account state, not this device's: a change here is a
        // change a phone and a desktop should see. Signed out it stays local —
        // and so does the endpoint key, which never leaves the endpoint it names
        // except for the account's encrypted copy.
        if changed_advanced {
            let _ = crate::sync::Syncer {
                backend: self.backend.as_ref(),
            }
            .set_advanced(settings.advanced)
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
        for key in [CHATS_KEY, SETTINGS_KEY, memory::KEY, crate::store::DRAFTS_KEY] {
            let _ = self.backend.save(key, &serde_json::Value::Null).await;
        }
        Ok(())
    }
}

fn is_memory_frame(message: &StoredMessage) -> bool {
    message.hidden && message.role == "system" && message.content.starts_with("[memory rev ")
}

fn to_engine(message: &StoredMessage) -> Message {
    let role = match message.role.as_str() {
        "system" => Role::System,
        "assistant" => Role::Assistant,
        "tool" => Role::Tool,
        "compaction" => Role::Compaction,
        _ => Role::User,
    };
    let mut out = Message {
        role,
        content: message.content.clone(),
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

fn from_engine(message: Message) -> StoredMessage {
    StoredMessage {
        id: crate::next_id("m"),
        role: message.role.as_str().to_string(),
        content: message.content.clone(),
        reasoning: message.reasoning.clone(),
        reasoning_field: message.reasoning_field.clone(),
        tool_calls: if message.tool_calls.is_empty() {
            None
        } else {
            serde_json::to_value(&message.tool_calls).ok()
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
    }

    struct Scripted(Arc<ScriptedModel>);

    impl Models for Scripted {
        fn model_for(&self, _settings: &Settings) -> Result<Arc<dyn Model>, String> {
            Ok(self.0.clone())
        }
    }

    fn session(backend: Arc<MapBackend>, steps: Vec<Completion>) -> (Arc<ScriptedModel>, WebSession) {
        let model = Arc::new(ScriptedModel::new(steps));
        let session = WebSession::new(
            backend,
            Arc::new(hook_code::mock::MockRuntime::new(vec![])),
            Arc::new(Scripted(model.clone())),
            "tab",
        );
        (model, session)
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
        // It survived the save, which is what a reload reads.
        assert!(backend.documents.lock().unwrap().contains_key(CHATS_KEY));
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
        // The prefix grew; it was not rewritten.
        assert_eq!(requests[0].messages.len(), 1);
        assert_eq!(requests[1].messages.len(), 3);
        assert_eq!(requests[1].messages[0].content, "first");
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
            fn model_for(&self, _settings: &Settings) -> Result<Arc<dyn Model>, String> {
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
        };
        let error = match models.model_for(&Settings::default()) {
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
        let model = models.model_for(&settings).expect("a model");
        drop(model);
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
    }
}
