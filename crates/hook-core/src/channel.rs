//! The browser channel: a loopback HTTP surface for Hook Browser.
//!
//! Why it exists. `hook-core` is the backend every product links, but the browser
//! has no Tauri: it cannot call an IPC command, and a `chrome://` renderer is not
//! allowed to make a network request at all (Chromium kills the renderer for
//! "Incorrect scheme"). So a *running* Hook app publishes this channel on
//! 127.0.0.1, writes a descriptor into the shared `app.hook` folder, and the
//! browser's own process reads it and asks the browser process to make the calls.
//!
//! It is the cheap proof of the direction `docs/browser-poc-plan.md` calls Step 3;
//! the shipping shape is a sidecar that owns auth and the turn. The routes and
//! their JSON are therefore deliberately boring, and [`ChannelBackend`] is the
//! seam: the sidecar implements the same trait without an `AppState`.
//!
//! Security, in order of what matters:
//!
//! * loopback only, one ephemeral port, and a token minted per process;
//! * the token lives in `<shared>/browser-channel.<product>.json`, beside the
//!   account file (mode 0600 where the OS has modes), and is required on every
//!   route but `/health`;
//! * nothing is served while signed out, so a signed-out machine has no window
//!   into a previous account's chats;
//! * the channel never renames, deletes or syncs a conversation — those stay in
//!   the window, with the user. The one setting it writes is the model the dock's
//!   picker chooses: Hook Browser has no other window, and the choice is this
//!   product's own (`Settings::model`), the same write the chat window's picker
//!   makes on its own product.

use std::collections::HashMap;
use std::future::Future;
use std::io::ErrorKind;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const MAX_HEAD: usize = 16 * 1024;
// A page read answers with up to 200k characters of text, and JSON escaping can
// double that. A `run_js` answer is whatever the script returned, and a
// `Page.captureScreenshot` is a base64 image, which is megabytes. So the cap has
// to hold the largest thing a tool legitimately hands back. The channel is
// loopback and token-authenticated; this is a size a browser really sends, not a
// trust boundary being widened. A body over the cap is refused, which a tool
// sees as a browser that never answered.
const MAX_BODY: usize = 8 * 1024 * 1024;
const DESCRIPTOR_PREFIX: &str = "browser-channel";

/// What the HTTP surface asks the application for.
///
/// A trait so the routes can be tested without a Tauri `AppHandle`, and so the
/// sidecar that replaces this channel can implement it directly.
pub trait ChannelBackend: Send + Sync {
    fn product(&self) -> &'static str;
    fn version(&self) -> String;
    fn signed_in(&self) -> bool;
    /// Advanced mode, as the account holds it. The dock asks once when it opens
    /// and draws the turn's thinking and tool calls from it; the rest of the
    /// surface is the same either way.
    fn advanced_mode(&self) -> bool;
    /// The settings and the account, in the shape the browser's Settings page
    /// draws: `preferences::settings_json` plus `signedIn`, `email`, `name`,
    /// `local`, `version` and `credits`. The default is what an older host can
    /// answer — `advancedMode` alone — so a dock keeps working against one.
    fn settings(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
        let advanced = self.advanced_mode();
        Box::pin(async move { Ok(json!({ "advancedMode": advanced })) })
    }
    /// Change the product's own preferences (theme, advanced mode, compaction)
    /// and answer the new `settings` view. Hook Browser's Settings page is this
    /// write: the same `settings.json` and account preference the desktop's
    /// Settings sheet changes.
    fn set_settings(
        &self,
        _patch: &Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
        Box::pin(async { Err("This host cannot change settings from Hook Browser.".into()) })
    }
    /// One of the Settings page's other actions — `memory`, `sync`, `sync-set`,
    /// `sync-now`, `providers-save`, `providers-delete`, `providers-models`, `providers-analytics`,
    /// `sign-out` — with its own JSON body. `Ok(None)` is a host that does not
    /// know the action.
    fn settings_action(
        &self,
        _action: &str,
        _body: &Value,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, String>> + Send + '_>> {
        Box::pin(async { Ok(None) })
    }
    /// One picture attached to a conversation, as a data URL the dock draws.
    /// `None` for an attachment that is not in that conversation, or a host
    /// that does not serve pictures.
    fn read_image(&self, _id: &str, _attachment: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    /// Every conversation the dock may show, newest first, without content.
    fn chats(&self) -> Result<Value, String>;
    /// One conversation with its messages, or `None` for a chat this channel
    /// does not serve (a coding chat belongs to the engine on its machine).
    fn chat(&self, id: &str) -> Result<Option<Value>, String>;
    /// True when every row of the conversation is on this machine. A chat the
    /// account's list only named so far is still loading: the dock's stream
    /// waits for it (and asks the host to fetch it) instead of ending on an
    /// empty list. Hosts without lazy loading answer true.
    fn chat_ready(&self, _id: &str) -> bool {
        true
    }
    /// Ask the host to fetch whatever the conversation is still missing from
    /// the account. Called while chat_ready is false.
    fn nudge_chat(&self, _id: &str) {}
    /// The newest page of a conversation for a dock that keeps rows (the
    /// `chat-open` request): `{ chat, messages, hasMoreBefore, ordered, order }`
    /// with the messages as store rows. `None` for a host that predates rows;
    /// the dock then opens on `chat` (the whole conversation).
    fn chat_open(&self, _id: &str, _limit: usize) -> Result<Option<Value>, String> {
        Ok(None)
    }
    /// A page of older history before `before` (the `chat-before` request):
    /// `{ messages, hasMoreBefore }` with the messages as store rows. `None`
    /// for a host that predates rows; the dock then offers no paging.
    fn chat_before(
        &self,
        _id: &str,
        _before: &str,
        _limit: usize,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, String>> + Send + '_>> {
        Box::pin(async { Ok(None) })
    }
    /// One-shot: the dock just asked to open `id` as rows, so its event stream
    /// should speak rows (`stream_rows`) rather than the whole-chat frames an
    /// older page reads.
    fn take_rows_watch(&self, _id: &str) -> bool {
        false
    }
    /// A rows-mode stream's look at the chat: `{ chat, seq }`, `seq` being the
    /// latest row change (see `chat_changes`). `None` for a chat that is gone
    /// or not served here.
    fn chat_watch(&self, _id: &str) -> Result<Option<Value>, String> {
        Ok(None)
    }
    /// Row changes after `since`, as `hook://chat-rows` payloads, plus the new
    /// sequence. `truncated` when changes after `since` were dropped: the
    /// stream then resyncs from a fresh window.
    fn chat_changes(&self, _id: &str, since: u64) -> (Vec<Value>, u64, bool) {
        (Vec::new(), since, false)
    }
    /// The conversation's whole order of message ids (for a rows resync).
    fn chat_order(&self, _id: &str) -> Vec<String> {
        Vec::new()
    }
    /// A page began watching the chat's stream, and stopped watching it.
    fn chat_watch_begin(&self, _id: &str) {}
    fn chat_watch_end(&self, _id: &str) {}
    /// How full one conversation's context window is, for the dock's meter:
    /// `{ usedTokens, windowTokens, thresholdPercent, auto }`. An older host
    /// that does not know the route answers `None`, and the page draws no
    /// meter rather than a made-up figure.
    fn chat_context(&self, _id: &str) -> Result<Option<Value>, String> {
        Ok(None)
    }
    /// The models the dock's picker offers on this host: this product's own
    /// endpoints, Hook's catalogue and what the account can spend, and the model
    /// this computer starts chats with. `None` for a host that does not know the
    /// route, and the page draws no picker.
    fn models(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, String>> + Send + '_>> {
        Box::pin(async { Ok(None) })
    }
    /// The model a conversation answers with — or, with no id, the one the next
    /// conversation starts with. `None` is the default. The same write the chat
    /// window's picker makes: the chat's own choice and this product's default.
    fn choose_model(&self, _id: Option<&str>, _model: Option<&str>) -> Result<(), String> {
        Err("This host cannot change the model.".into())
    }
    /// Start an empty conversation and return its id: the dock sends its first
    /// message into a chat it has not created yet.
    fn create(&self) -> Result<String, String>;
    /// Append the user's message and start the turn. Returns immediately: the
    /// browser watches the turn through `GET /chats/<id>/events` while it runs
    /// (`stream_chat`), so this call has nothing to keep alive.
    ///
    /// `context` is what the browser is showing (active tab, title, URL,
    /// highlight). It belongs to this message's turn only: it rides along with
    /// the message and is never kept in the process's window context, which is
    /// the product window on this computer answering for itself.
    fn send(&self, id: &str, text: &str, context: &str) -> Result<(), String>;
    /// Stop a chat's turn wherever it runs and say what the Stop got: true
    /// when a stream here was cancelled, false when nothing was running
    /// anywhere, and `owner` naming the machine or process the stop was handed
    /// to when another one holds the turn (another instance on this computer —
    /// the browser's host beside Hook's window — or another machine). A
    /// `turn.stop` that could not be delivered is the `Err` sentence.
    fn stop(
        &self,
        id: &str,
    ) -> Pin<Box<dyn Future<Output = Result<crate::session::StopOutcome, String>> + Send + '_>>;
    /// The next page task for this machine's browser, held open until there is
    /// one or `wait` runs out. `None` is "nothing to do", which is also how an
    /// idle browser says it is alive: every poll is a heartbeat.
    fn browser_task(
        &self,
        wait: std::time::Duration,
    ) -> Pin<Box<dyn Future<Output = Option<Value>> + Send + '_>>;
    /// The browser's answer to one task, by id.
    fn browser_answer(&self, id: &str, body: &Value);
    /// One API call a script running in the browser page made, answered by the
    /// host that started the run. The reply is the `{ok, value | error}`
    /// envelope a script catches, so a page never decides what a call means.
    fn browser_call(
        &self,
        run: &str,
        name: &str,
        args: &Value,
    ) -> Pin<Box<dyn Future<Output = Value> + Send + '_>>;
    /// The account, as `auth_signer` sees it: the pending code while the device
    /// flow waits, and `signed_in` once it has been approved.
    fn sign_in_state(&self) -> Value;
    /// Starts the device flow for the browser page. The page shows the code; the
    /// app keeps polling and is what writes the account file, so the page has
    /// nothing to hold onto but a number.
    fn start_sign_in(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>>;
    /// Abandons a pending flow, so a page that was closed is not left waiting on
    /// a code the app will never finish.
    fn cancel_sign_in(&self);
}

/// The live backend: the running app's store, turn state and account.
pub struct LiveBackend {
    pub state: Arc<crate::state::AppState>,
    /// Chats whose dock just sent `chat-open` over the settings-action route:
    /// the stream opened right behind it should speak rows. One-shot; the
    /// marker expires so an open with no stream behind it leaks nothing.
    pub rows_watch: Mutex<HashMap<String, std::time::Instant>>,
}

/// How long a `chat-open` marks its conversation for a rows-mode stream.
const ROWS_WATCH_TTL: std::time::Duration = std::time::Duration::from_secs(30);

fn page_json(page: &crate::store::ChatPage) -> Value {
    json!({
        "messages": page.messages,
        "hasMoreBefore": page.has_more_before,
    })
}

impl LiveBackend {
    /// The chat row the dock draws: meta plus whether a turn runs here and
    /// whether this account's cloud sync is off.
    fn rows_chat(&self, meta: &crate::store::ChatMeta) -> Value {
        let unsynced = !self.state.sync.status().enabled;
        meta_json(meta, self.state.turns.is_busy(&meta.id), unsynced)
    }

    /// `chat-open`: the newest page of a conversation plus its whole order.
    fn open_view(&self, id: &str, limit: usize) -> Result<Option<Value>, String> {
        let tail = match self.state.store.tail(id, limit) {
            Ok(tail) => tail,
            Err(error) if error.to_lowercase().contains("not found") => return Ok(None),
            Err(error) => return Err(error),
        };
        if tail.meta.kind.as_deref() == Some("coding") {
            return Ok(None);
        }
        // Opening is what wakes the chat: a conversation this machine only has
        // as a meta row fetches its newest page now, and the rows stream the
        // dock opens right behind it carries the rows that land.
        self.state.sync.note_open(id);
        self.state.sync.wake_chat(id);
        let order = self.state.store.order(id).unwrap_or_default();
        Ok(Some(json!({
            "chat": self.rows_chat(&tail.meta),
            "messages": tail.messages,
            "hasMoreBefore": tail.has_more_before,
            "ordered": tail.ordered,
            "order": order,
        })))
    }
}

fn message_json(message: &crate::store::Message) -> Value {
    // Advanced mode draws what a reply did on the way to answering it, so the
    // thinking, the calls and the result rows travel too. A simple-mode page
    // ignores the extra fields; the builder in `packages/chat` is what decides.
    json!({
        "id": message.id,
        "role": message.role,
        "content": message.content,
        "status": message.status,
        "hidden": message.hidden,
        "error": message.error,
        "reasoning": message.reasoning,
        "toolCalls": message.tool_calls.as_ref().map(|calls| {
            calls
                .iter()
                .map(|call| {
                    json!({
                        "id": call.id,
                        "name": call.name,
                        "arguments": call.arguments,
                    })
                })
                .collect::<Vec<Value>>()
        }),
        "toolCallId": message.tool_call_id,
        "usage": message.usage.as_ref().map(|usage| {
            json!({
                "promptTokens": usage.prompt_tokens,
                "completionTokens": usage.completion_tokens,
                "contextTokens": usage.context_tokens,
                "streamMs": usage.stream_ms,
            })
        }),
        "paths": message.paths,
        // Attachments travel by reference: the dock draws each picture through
        // `GET /chats/<id>/images/<attachment id>`, which answers the bytes as
        // a data URL. Without them a picture message is an empty bubble.
        "attachments": message.attachments.iter().map(|attachment| json!({
            "id": attachment.id,
            "file": attachment.file,
            "mime": attachment.mime,
            "width": attachment.width,
            "height": attachment.height,
            "bytes": attachment.bytes,
            "kind": attachment.kind,
        })).collect::<Vec<Value>>(),
        "compaction": message.compaction.as_ref().map(|fold| {
            json!({
                "messages": fold.messages,
                "tokensBefore": fold.tokens_before,
                "tokensAfter": fold.tokens_after,
            })
        }),
    })
}

fn meta_json(meta: &crate::store::ChatMeta, busy: bool, unsynced: bool) -> Value {
    json!({
        "id": meta.id,
        "title": meta.title,
        "updatedAt": meta.updated_at,
        "busy": busy,
        "unsynced": unsynced,
        // The model this conversation answers with (`provider/model`), or null
        // for this product's own choice: the dock's picker shows which is in force.
        "model": meta.model,
    })
}

impl ChannelBackend for LiveBackend {
    fn product(&self) -> &'static str {
        self.state.product.slug()
    }

    fn version(&self) -> String {
        crate::version::current()
    }

    fn signed_in(&self) -> bool {
        self.state.auth.token().is_some()
    }

    fn advanced_mode(&self) -> bool {
        self.state.advanced_mode()
    }

    fn settings(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
        Box::pin(async move {
            let state = &self.state;
            let auth = state.auth.view();
            let mut view = crate::preferences::settings_json(state);
            view["signedIn"] = json!(self.signed_in());
            view["email"] = json!(auth.email);
            view["name"] = json!(auth.name);
            view["local"] = json!(auth.local);
            view["version"] = json!(self.version());
            view["credits"] = match crate::preferences::credits_balance(state).await {
                Ok(credits) => json!({
                    "balance": credits.get("balance").and_then(Value::as_f64).unwrap_or(0.0),
                    "enforced": credits.get("enforced").and_then(Value::as_bool).unwrap_or(false),
                }),
                Err(_) => Value::Null,
            };
            Ok(view)
        })
    }

    fn set_settings(
        &self,
        patch: &Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
        let patch = patch.clone();
        Box::pin(async move {
            let state = &self.state;
            if let Some(theme) = patch.get("theme").and_then(Value::as_str) {
                crate::preferences::set_theme(state, theme)?;
            }
            if let Some(enabled) = patch.get("analyticsEnabled").and_then(Value::as_bool) {
                crate::preferences::set_analytics_enabled(state, enabled)?;
            }
            if let Some(enabled) = patch.get("advancedMode").and_then(Value::as_bool) {
                crate::preferences::set_advanced_mode(state, enabled).await?;
            }
            let compaction = ["compactAuto", "compactAtPercent", "compactSelf"]
                .iter()
                .any(|key| patch.get(*key).is_some());
            if compaction {
                let current = state.compact_preferences();
                let rules = crate::compact::Rules::resolve(&state.cfg, current, None);
                let auto = patch
                    .get("compactAuto")
                    .and_then(Value::as_bool)
                    .unwrap_or(rules.enabled);
                let at = patch
                    .get("compactAtPercent")
                    .and_then(Value::as_u64)
                    .map(|n| n as u8)
                    .unwrap_or((rules.at * 100.0).round().clamp(1.0, 100.0) as u8);
                let self_compact = patch
                    .get("compactSelf")
                    .and_then(Value::as_bool)
                    .unwrap_or(rules.self_compact);
                crate::preferences::set_compaction(state, auto, at, self_compact).await?;
            }
            self.settings().await
        })
    }

    fn settings_action(
        &self,
        action: &str,
        body: &Value,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, String>> + Send + '_>> {
        let action = action.to_string();
        let body = body.clone();
        Box::pin(async move {
            let state = &self.state;
            match action.as_str() {
                "memory" => {
                    let op = body.get("op").and_then(Value::as_str).unwrap_or("list");
                    let view = match op {
                        "list" => crate::preferences::memory_view(state),
                        "save" => crate::preferences::memory_save(
                            state,
                            body.get("text").and_then(Value::as_str).unwrap_or_default(),
                            body.get("kind").and_then(Value::as_str),
                            body.get("pinned").and_then(Value::as_bool),
                        )?,
                        "update" => crate::preferences::memory_update(
                            state,
                            body.get("id").and_then(Value::as_str).unwrap_or_default(),
                            body.get("text").and_then(Value::as_str),
                            body.get("pinned").and_then(Value::as_bool),
                        )?,
                        "delete" => crate::preferences::memory_delete(
                            state,
                            body.get("id").and_then(Value::as_str).unwrap_or_default(),
                        )?,
                        "clear" => crate::preferences::memory_clear(state)?,
                        "enabled" => crate::preferences::memory_set_enabled(
                            state,
                            body.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                        )?,
                        other => return Err(format!("Unknown memory action: {other}")),
                    };
                    Ok(Some(json!({ "memory": view })))
                }
                "sync" => Ok(Some(json!({
                    "sync": state.sync.status(),
                    "signedIn": self.signed_in(),
                    "local": state.auth.local(),
                }))),
                "sync-set" => {
                    let enabled = body
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .ok_or("sync-set needs enabled: true or false.")?;
                    crate::preferences::set_cloud_sync(state, enabled).await?;
                    Ok(Some(json!({
                        "sync": state.sync.status(),
                        "signedIn": self.signed_in(),
                        "local": state.auth.local(),
                    })))
                }
                "sync-now" => {
                    state.sync.wake();
                    Ok(Some(json!({ "started": true })))
                }
                "providers-save" => {
                    let id = body
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty());
                    let models = body
                        .get("models")
                        .and_then(Value::as_array)
                        .map(|rows| {
                            rows.iter()
                                .filter_map(Value::as_str)
                                .map(str::to_string)
                                .collect::<Vec<String>>()
                        })
                        .unwrap_or_default();
                    crate::preferences::save_provider(
                        state,
                        id,
                        body.get("name").and_then(Value::as_str).unwrap_or_default(),
                        body.get("baseUrl").and_then(Value::as_str).unwrap_or_default(),
                        body.get("apiKey").and_then(Value::as_str),
                        body.get("model").and_then(Value::as_str).unwrap_or_default(),
                        models,
                    )?;
                    let settings = self.settings().await?;
                    Ok(Some(json!({ "settings": settings })))
                }
                "providers-delete" => {
                    let id = body
                        .get("id")
                        .and_then(Value::as_str)
                        .ok_or("providers-delete needs an id.")?;
                    crate::preferences::delete_provider(state, id)?;
                    let settings = self.settings().await?;
                    Ok(Some(json!({ "settings": settings })))
                }
                "providers-models" => {
                    let models = crate::preferences::custom_models(
                        state,
                        body.get("baseUrl").and_then(Value::as_str),
                        body.get("apiKey").and_then(Value::as_str),
                        body.get("providerId").and_then(Value::as_str),
                    )
                    .await?;
                    Ok(Some(json!({ "models": models })))
                }
                "providers-imports" => {
                    let imports = crate::provider_import::scan().await;
                    Ok(Some(json!({ "imports": imports })))
                }
                "providers-analytics" => {
                    let kind = body.get("kind").and_then(Value::as_str).unwrap_or_default();
                    if matches!(kind, "byok_setup_opened" | "byok_connect_started" | "byok_connect_failed") {
                        let detail = body.get("detail").and_then(Value::as_str);
                        crate::analytics::track_detail(state, kind, detail);
                    }
                    Ok(Some(json!({})))
                }
                "sign-out" => {
                    let view = crate::preferences::sign_out(state).await;
                    Ok(Some(json!({ "auth": view })))
                }
                // The chat-row requests the typed mojom page handler has no
                // method for yet travel through this route as plain JSON:
                // opening a conversation on its newest page, and reading the
                // page of history before a message. An older host answers
                // "Unknown settings action" and the page falls back to the
                // whole chat through GetChat.
                "chat-open" => {
                    let chat_id = body
                        .get("chatId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .ok_or("chat-open needs a chatId.")?;
                    let limit = body
                        .get("limit")
                        .and_then(Value::as_u64)
                        .unwrap_or(ROWS_TAIL as u64)
                        .clamp(1, 200) as usize;
                    match self.open_view(chat_id, limit)? {
                        Some(view) => {
                            self.rows_watch
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .insert(chat_id.to_string(), std::time::Instant::now());
                            Ok(Some(view))
                        }
                        None => Ok(None),
                    }
                }
                "chat-before" => {
                    let chat_id = body
                        .get("chatId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .ok_or("chat-before needs a chatId.")?;
                    let before = body
                        .get("beforeId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .ok_or("chat-before needs a beforeId.")?;
                    let limit = body
                        .get("limit")
                        .and_then(Value::as_u64)
                        .unwrap_or(40)
                        .clamp(1, 200) as usize;
                    self.chat_before(chat_id, before, limit).await
                }
                other => Err(format!("Unknown settings action: {other}")),
            }
        })
    }

    fn read_image(&self, id: &str, attachment: &str) -> Result<Option<String>, String> {
        crate::preferences::read_image(&self.state, id, attachment)
    }

    fn chats(&self) -> Result<Value, String> {
        let unsynced = !self.state.sync.status().enabled;
        let list = self.state.store.list()?;
        let rows: Vec<Value> = list
            .iter()
            // A legacy direct coding chat was local to its computer. The boot
            // migration removes the kind; the filter stays for a copy written
            // by an older build before that migration ran.
            .filter(|meta| meta.kind.as_deref() != Some("coding"))
            .map(|meta| meta_json(meta, self.state.turns.is_busy(&meta.id), unsynced))
            .collect();
        Ok(Value::Array(rows))
    }

    fn chat_ready(&self, id: &str) -> bool {
        self.state.store.is_complete(id) || self.state.store.is_local_only(id)
    }

    fn nudge_chat(&self, id: &str) {
        if self.state.sync.status().enabled && !self.state.store.is_complete(id) {
            self.state.sync.wake_chat(id);
        }
    }

    fn chat_open(&self, id: &str, limit: usize) -> Result<Option<Value>, String> {
        self.open_view(id, limit)
    }

    fn chat_before(
        &self,
        id: &str,
        before: &str,
        limit: usize,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, String>> + Send + '_>> {
        let state = self.state.clone();
        let id = id.to_string();
        let before = before.to_string();
        Box::pin(async move {
            if let Ok(Some(page)) = state.store.page_before(&id, &before, limit) {
                if page.complete {
                    return Ok(Some(page_json(&page)));
                }
            }
            match state.sync.page_before(&id, &before, limit).await {
                Ok(page) => Ok(Some(page_json(&page))),
                Err(error) if error == "stale_window" => Err("stale_window".into()),
                Err(error) if error.to_lowercase().contains("not found") => Ok(None),
                Err(error) => Err(error),
            }
        })
    }

    fn take_rows_watch(&self, id: &str) -> bool {
        let mut watch = self.rows_watch.lock().unwrap_or_else(|e| e.into_inner());
        match watch.remove(id) {
            Some(at) => at.elapsed() < ROWS_WATCH_TTL,
            None => false,
        }
    }

    fn chat_watch(&self, id: &str) -> Result<Option<Value>, String> {
        let Some(head) = self.state.store.head(id)? else {
            return Ok(None);
        };
        if head.trashed || head.meta.kind.as_deref() == Some("coding") {
            return Ok(None);
        }
        Ok(Some(json!({
            "chat": self.rows_chat(&head.meta),
            "seq": self.state.store.change_head(id),
        })))
    }

    fn chat_changes(&self, id: &str, since: u64) -> (Vec<Value>, u64, bool) {
        self.state.store.changes_since(id, since)
    }

    fn chat_order(&self, id: &str) -> Vec<String> {
        self.state.store.order(id).unwrap_or_default()
    }

    fn chat_watch_begin(&self, id: &str) {
        self.state.sync.note_open(id);
        self.state.sync.wake_chat(id);
    }

    fn chat_watch_end(&self, id: &str) {
        self.state.sync.note_closed(id);
    }

    fn chat(&self, id: &str) -> Result<Option<Value>, String> {
        // A chat only the account has named yet (this machine has never opened
        // it) is fetched while the dock waits for it: see chat_ready/nudge_chat.
        let chat = self.state.store.load(id)?;
        if chat.meta.kind.as_deref() == Some("coding") {
            return Ok(None);
        }
        let unsynced = !self.state.sync.status().enabled;
        let messages: Vec<Value> = chat.messages.iter().map(message_json).collect();
        Ok(Some(json!({
            "chat": meta_json(&chat.meta, self.state.turns.is_busy(id), unsynced),
            "messages": messages,
        })))
    }

    fn create(&self) -> Result<String, String> {
        let mut chat = crate::store::Chat::new();
        let id = chat.meta.id.clone();
        self.state.store.create(&mut chat)?;
        Ok(id)
    }

    fn chat_context(&self, id: &str) -> Result<Option<Value>, String> {
        let Ok(chat) = self.state.store.load(id) else {
            return Ok(None);
        };
        if chat.meta.kind.as_deref() == Some("coding") {
            return Ok(None);
        }
        let rules = self.state.compact_rules(id);
        Ok(Some(json!({
            "usedTokens": crate::compact::estimate(&chat),
            "windowTokens": rules.window,
            "thresholdPercent": rules.threshold_percent() as u64,
            "auto": rules.enabled,
        })))
    }

    fn models(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, String>> + Send + '_>> {
        let state = self.state.clone();
        Box::pin(async move {
            // This product's own endpoints, as the Settings sheet names them.
            // Never the key: the page only needs to name them in a picker.
            let providers: Vec<Value> = state
                .settings
                .providers()
                .into_iter()
                .map(|provider| {
                    json!({
                        "id": provider.slug(),
                        "name": provider.label(),
                        "model": provider.model,
                        "models": provider.models,
                    })
                })
                .collect();
            // Hook's catalogue and the credit balance are the account's, read
            // the way the chat window reads them. Either failing leaves that
            // group out rather than failing the list: the personal endpoints
            // alone are still worth picking from.
            let (catalogue, credits) = tokio::join!(
                crate::session::account_get(&state, "/api/providers"),
                crate::session::account_get(&state, "/api/credits"),
            );
            Ok(Some(json!({
                "model": state.settings.model(),
                "thinking": state.settings.thinking(),
                "providers": providers,
                "catalogue": catalogue.unwrap_or(Value::Null),
                "credits": credits.unwrap_or(Value::Null),
            })))
        })
    }

    fn choose_model(&self, id: Option<&str>, model: Option<&str>) -> Result<(), String> {
        let chosen = model
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string);
        match id {
            // The same write the chat window's picker makes: the
            // conversation's own choice and this product's default for the next.
            Some(id) => {
                crate::session::save_chat_model(&self.state, id, chosen)?;
            }
            None => {
                self.state.settings.set_model(chosen.as_deref())?;
                crate::analytics::track(&self.state, "model_chosen");
            }
        }
        Ok(())
    }

    fn send(&self, id: &str, text: &str, context: &str) -> Result<(), String> {
        // The dock's context travels with this message's turn. It must not be
        // written into the window context: that slot outlives the message, and
        // the desktop window's next turn would carry the browser's tab as if it
        // had been looking at it (bug #4789).
        crate::session::send_chat_message(&self.state, id, text, Some(context))
    }

    fn stop(
        &self,
        id: &str,
    ) -> Pin<Box<dyn Future<Output = Result<crate::session::StopOutcome, String>> + Send + '_>> {
        let id = id.to_string();
        Box::pin(async move { crate::session::stop_turn(&self.state, &id).await })
    }

    fn browser_task(
        &self,
        wait: std::time::Duration,
    ) -> Pin<Box<dyn Future<Output = Option<Value>> + Send + '_>> {
        Box::pin(async move { self.state.browser.next_waiting(wait).await })
    }

    fn browser_answer(&self, id: &str, body: &Value) {
        self.state.browser.answer(id, body.clone());
    }

    fn browser_call(
        &self,
        run: &str,
        name: &str,
        args: &Value,
    ) -> Pin<Box<dyn Future<Output = Value> + Send + '_>> {
        let run = run.to_string();
        let name = name.to_string();
        let args = args.clone();
        let tasks = self.state.browser.clone();
        Box::pin(async move { tasks.call_future(&run, &name, &args).await })
    }

    fn sign_in_state(&self) -> Value {
        serde_json::to_value(self.state.auth.view()).unwrap_or(Value::Null)
    }

    fn cancel_sign_in(&self) {
        self.state.auth.cancel();
    }

    fn start_sign_in(
        &self,
    ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
        Box::pin(async move {
            let view = crate::session::begin_browser_sign_in(&self.state).await?;
            serde_json::to_value(view).map_err(|error| error.to_string())
        })
    }
}

/// The server itself: one port, one token, one descriptor file.
pub struct Channel {
    token: String,
    port: AtomicU16,
    descriptor: Mutex<Option<PathBuf>>,
}

impl Default for Channel {
    fn default() -> Self {
        Self::new()
    }
}

impl Channel {
    pub fn new() -> Self {
        Self::with_token(
            &(uuid::Uuid::new_v4().simple().to_string()
                + &uuid::Uuid::new_v4().simple().to_string()),
        )
    }

    fn with_token(token: &str) -> Self {
        Self {
            token: token.to_string(),
            port: AtomicU16::new(0),
            descriptor: Mutex::new(None),
        }
    }

    /// Bind, publish the descriptor, and serve until the process ends.
    ///
    /// `shared` is `lib::shared_dir()`; the descriptor goes there because that is
    /// the one place every product — and Hook Browser — already agrees on.
    pub fn serve(
        self: &Arc<Self>,
        backend: Arc<dyn ChannelBackend>,
        shared: Option<&std::path::Path>,
    ) {
        if std::env::var("HOOK_CHANNEL").map(|value| value == "0").unwrap_or(false) {
            return;
        }
        let port = match self.bind_and_serve(backend.clone()) {
            Ok(port) => port,
            Err(error) => {
                eprintln!("hook: the browser channel is unavailable: {error}");
                crate::observability::report(
                    "channel",
                    &format!("browser channel unavailable: {error}"),
                );
                return;
            }
        };
        if let Some(path) = descriptor_path(shared, backend.product()) {
            match write_descriptor(&path, port, &self.token, backend.as_ref()) {
                Ok(()) => *lock(&self.descriptor) = Some(path),
                Err(error) => {
                    eprintln!("hook: could not publish the browser channel: {error}");
                    crate::observability::report(
                        "channel",
                        &format!("could not publish the browser channel: {error}"),
                    );
                }
            }
        }
    }

    /// Bind the port and start accepting. Returns the port.
    ///
    /// Separate from `serve` so a test can drive the real HTTP surface without a
    /// descriptor file (and therefore without a data folder).
    /// Where a client should look, for a log line. Empty until the port is bound.
    pub fn describe(&self) -> String {
        match self.port.load(Ordering::SeqCst) {
            0 => "not started".to_string(),
            port => format!("http://127.0.0.1:{port}"),
        }
    }

    fn bind_and_serve(self: &Arc<Self>, backend: Arc<dyn ChannelBackend>) -> std::io::Result<u16> {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        self.port.store(port, Ordering::SeqCst);

        let token = self.token.clone();
        crate::rt::spawn(async move {
            let listener = match tokio::net::TcpListener::from_std(listener) {
                Ok(listener) => listener,
                Err(error) => {
                    eprintln!("hook: the browser channel failed: {error}");
                    crate::observability::report(
                        "channel",
                        &format!("browser channel listener failed: {error}"),
                    );
                    return;
                }
            };
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    continue;
                };
                let backend = backend.clone();
                let token = token.clone();
                crate::rt::spawn(async move {
                    if let Err(error) = handle(stream, &token, backend).await {
                        if error.kind() != ErrorKind::BrokenPipe
                            && error.kind() != ErrorKind::ConnectionReset
                        {
                            eprintln!("hook: browser channel request failed: {error}");
                        }
                    }
                });
            }
        });
        Ok(port)
    }
}

impl Drop for Channel {
    fn drop(&mut self) {
        if let Some(path) = lock(&self.descriptor).take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|error| error.into_inner())
}

/// Where this product's descriptor goes: `browser-channel.<product>.json` inside
/// `lib::shared_dir()`, beside the account file.
///
/// One file per product, because the folder is shared and two hosts running at
/// once is the normal case once the browser is a product of its own: a Hook app
/// in the tray and the browser's own host must not overwrite each other's token,
/// and a browser must be able to tell which of them answered.
fn descriptor_path(shared: Option<&std::path::Path>, product: &str) -> Option<PathBuf> {
    Some(shared?.join(format!("{DESCRIPTOR_PREFIX}.{product}.json")))
}

fn write_descriptor(
    path: &std::path::Path,
    port: u16,
    token: &str,
    backend: &dyn ChannelBackend,
) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|error| error.to_string())?;
    }
    let body = json!({
        "port": port,
        "token": token,
        "pid": std::process::id(),
        "product": backend.product(),
        "version": backend.version(),
    });
    let raw = serde_json::to_string_pretty(&body).map_err(|error| error.to_string())?;
    // A unique temp name, then a rename: a browser reading this file sees the old
    // descriptor or the new one, never half a token.
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = path.with_extension(format!("json.tmp-{}-{unique}", std::process::id()));
    std::fs::write(&tmp, raw).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, path).map_err(|error| error.to_string())
}

/// A sibling host that is already serving this product's channel.
pub struct LiveHost {
    /// The process that wrote the descriptor.
    pub pid: u32,
    /// The port it answers on.
    pub port: u16,
}

/// The sibling host already serving this product's channel, if there is one.
///
/// A host publishes `browser-channel.<product>.json` when it starts serving, and
/// the browser adopts whatever that file names. Two hosts on one shared folder
/// are therefore one too many: the second would overwrite the live host's port
/// and token, and the browser would adopt a host with none of the running
/// turn's state (`docs/browser-host.md`, "One host per machine"). So a host
/// asks this before it binds anything: a descriptor that names another process
/// which still answers `/health` on the port it published is a host that is
/// already serving, and the second exits without writing a byte.
///
/// Liveness is the health route, not the pid: a host killed outright leaves its
/// file behind (`Channel::drop` never ran), and only the port says whether
/// anyone is still listening. The pid is returned for the line the caller
/// prints, not as the verdict.
pub fn live_sibling(shared: Option<&std::path::Path>, product: &str) -> Option<LiveHost> {
    let path = descriptor_path(shared, product)?;
    let raw = std::fs::read_to_string(&path).ok()?;
    let body: Value = serde_json::from_str(&raw).ok()?;
    let port = body.get("port").and_then(Value::as_u64)?;
    if port == 0 || port > u16::MAX as u64 {
        return None;
    }
    let port = port as u16;
    let pid = body.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32;
    if pid == std::process::id() {
        return None;
    }
    let described = body.get("product").and_then(Value::as_str);
    if health_answers(port, described, product) {
        Some(LiveHost { pid, port })
    } else {
        None
    }
}

/// One `GET /health` against `127.0.0.1:port`, with a short deadline of its
/// own: the caller is deciding whether to start a whole backend, and the only
/// question is "is anyone there?". The product the route reports has to be the
/// product the descriptor was found under — a port that was handed to some
/// other listener in between is not that host.
fn health_answers(port: u16, described: Option<&str>, product: &str) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;

    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(600)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(900)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(900)));
    let request =
        format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut raw = String::new();
    // The body is a few dozen bytes and the route closes the connection, so
    // reading to the end is bounded by the read timeout.
    if stream.read_to_string(&mut raw).is_err() {
        return false;
    }
    let Some((head, body)) = raw.split_once("\r\n\r\n") else {
        return false;
    };
    if !head.starts_with("HTTP/1.1 200") {
        return false;
    }
    let Ok(json) = serde_json::from_str::<Value>(body) else {
        return false;
    };
    if json.get("ok").and_then(Value::as_bool) != Some(true) {
        return false;
    }
    match json.get("product").and_then(Value::as_str) {
        Some(served) => served == product && described.map_or(true, |named| named == served),
        None => true,
    }
}

// ------------------------------------------------------------------ requests --

struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn token(&self) -> Option<&str> {
        if let Some(value) = self.header("authorization") {
            if let Some(rest) = value.strip_prefix("Bearer ") {
                return Some(rest.trim());
            }
        }
        self.header("x-hook-token")
    }
}

#[derive(Deserialize)]
struct SendBody {
    text: String,
    #[serde(default)]
    context: String,
}

/// The model the dock's picker chose. Absent or null is "the default".
#[derive(Deserialize)]
struct ModelBody {
    #[serde(default)]
    model: Option<String>,
}

async fn read_request(stream: &mut tokio::net::TcpStream) -> std::io::Result<Option<Request>> {
    let mut head = Vec::with_capacity(1024);
    let mut chunk = [0u8; 4096];
    let split = loop {
        if head.len() > MAX_HEAD {
            return Ok(None);
        }
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Ok(None);
        }
        head.extend_from_slice(&chunk[..read]);
        if let Some(at) = head.windows(4).position(|window| window == b"\r\n\r\n") {
            break at + 4;
        }
    };

    let text = String::from_utf8_lossy(&head[..split]).to_string();
    let mut lines = text.lines();
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("").to_ascii_uppercase();
    let target = first.next().unwrap_or("/");
    let path = target.split(['?', '#']).next().unwrap_or("/").to_string();

    let mut headers = Vec::new();
    let mut length = 0usize;
    for line in lines {
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim().to_string();
        let value = value.trim().to_string();
        if key.eq_ignore_ascii_case("content-length") {
            length = value.parse().unwrap_or(0);
        }
        headers.push((key, value));
    }

    let mut body = head[split..].to_vec();
    if length > MAX_BODY {
        return Ok(None);
    }
    while body.len() < length {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }

    Ok(Some(Request {
        method,
        path,
        headers,
        body,
    }))
}

async fn respond(
    stream: &mut tokio::net::TcpStream,
    status: u16,
    body: &Value,
) -> std::io::Result<()> {
    let payload = serde_json::to_string(body).unwrap_or_else(|_| "{\"ok\":false}".into());
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {length}\r\n\
         Cache-Control: no-store\r\n\
         Access-Control-Allow-Origin: *\r\n\
         Connection: close\r\n\r\n",
        reason = reason_for(status),
        length = payload.len(),
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(payload.as_bytes()).await?;
    stream.flush().await
}

/// A 200 that merges `ok: true` into a JSON object answer. The routes above
/// mostly build their own body; the settings ones hand back a view the host
/// built (a settings object, a memory view), and the page expects the channel's
/// usual envelope on top of it.
async fn respond_ok(stream: &mut tokio::net::TcpStream, mut body: Value) -> std::io::Result<()> {
    if let Some(object) = body.as_object_mut() {
        object.insert("ok".into(), json!(true));
    } else {
        body = json!({ "ok": true, "value": body });
    }
    respond(stream, 200, &body).await
}

/// One server-sent event: `event:` names it, `data:` is the JSON the page reads.
/// The three fields in it (`kind`, `text`, `messages`) are the same ones the
/// dock's `DockEvent` already has, so the stream is not a second protocol.
async fn sse(
    stream: &mut tokio::net::TcpStream,
    event: &str,
    data: &Value,
) -> std::io::Result<()> {
    let payload = serde_json::to_string(data).unwrap_or_else(|_| "{}".into());
    // A JSON body cannot contain a raw newline, so one `data:` line is enough.
    let frame = format!("event: {event}\ndata: {payload}\n\n");
    stream.write_all(frame.as_bytes()).await?;
    stream.flush().await
}

/// How often the host looks at its own store while a turn runs. This is the only
/// clock in the loop: the browser no longer asks, so nothing here is a request.
/// The stream has no wall-clock limit of its own: it ends when the turn does
/// (`done`), or when a write fails against a browser that has gone.
const STREAM_TICK: std::time::Duration = std::time::Duration::from_millis(80);
/// `send` answers after the turn is kicked, so a stream opened right behind it can
/// look at the chat a hair early. This is how long it waits before deciding the
/// turn it was opened for has already finished.
const STREAM_GRACE: std::time::Duration = std::time::Duration::from_secs(3);
/// A comment line keeps a quiet turn (a long tool call) from looking like a dead
/// connection to anything between here and the page.
const STREAM_KEEPALIVE: std::time::Duration = std::time::Duration::from_secs(15);

fn view_parts(view: &Value) -> (bool, Vec<Value>, Value) {
    let busy = view
        .get("chat")
        .and_then(|chat| chat.get("busy"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let messages = view
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let chat = view.get("chat").cloned().unwrap_or(Value::Null);
    (busy, messages, chat)
}

/// How many rows of a conversation a rows-mode stream opens with.
const ROWS_TAIL: usize = 30;

/// The newest assistant row in a set of rows: the baseline a delta frame grows
/// from after a snapshot or a resync.
fn answer_baseline(rows: &[Value]) -> (Option<String>, String) {
    let mut id = None;
    let mut text = String::new();
    for row in rows {
        if row.get("role").and_then(Value::as_str) == Some("assistant") {
            id = row.get("id").and_then(Value::as_str).map(str::to_string);
            text = row
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
        }
    }
    (id, text)
}

/// One conversation kept as rows: the dock opened it with `chat-open` and this
/// stream is its subscription until the page drops the observer.
///
/// A `rows` frame is the same payload `hook://chat-rows` carries (the rows
/// written or changed, the ids removed, the order when it moved, the meta when
/// it changed), so the page applies only what moved. A growing reply's text is
/// sent as `delta` frames exactly like the whole-chat stream; `started` and
/// `done` only announce a turn and its meta.
async fn stream_rows(
    stream: &mut tokio::net::TcpStream,
    backend: Arc<dyn ChannelBackend>,
    id: &str,
) -> std::io::Result<()> {
    // The sequence is read before the snapshot: a change that lands between
    // the two is then sent after it (applying a row twice is harmless, a row
    // skipped for good is not).
    let start_seq = match backend.chat_watch(id) {
        Ok(Some(watch)) => watch.get("seq").and_then(Value::as_u64).unwrap_or(0),
        Ok(None) => {
            return respond(
                stream,
                404,
                &json!({ "ok": false, "error": "That conversation is not served here." }),
            )
            .await
        }
        Err(error) => {
            return respond(stream, 500, &json!({ "ok": false, "error": error })).await
        }
    };
    let open = match backend.chat_open(id, ROWS_TAIL) {
        Ok(Some(open)) => open,
        Ok(None) => {
            return respond(
                stream,
                404,
                &json!({ "ok": false, "error": "That conversation is not served here." }),
            )
            .await
        }
        Err(error) => {
            return respond(stream, 500, &json!({ "ok": false, "error": error })).await
        }
    };
    stream
        .write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nX-Accel-Buffering: no\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
        )
        .await?;
    stream.flush().await?;
    backend.chat_watch_begin(id);
    let result = stream_rows_loop(stream, backend.as_ref(), id, open, start_seq).await;
    backend.chat_watch_end(id);
    result
}

async fn stream_rows_loop(
    stream: &mut tokio::net::TcpStream,
    backend: &dyn ChannelBackend,
    id: &str,
    open: Value,
    start_seq: u64,
) -> std::io::Result<()> {
    let mut order: Vec<String> =
        serde_json::from_value(open.get("order").cloned().unwrap_or(Value::Null)).unwrap_or_default();
    let opened: Vec<Value> = open
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let (mut answer_id, mut answer_text) = answer_baseline(&opened);
    let mut written = std::time::Instant::now();
    sse(
        stream,
        "rows",
        &json!({
            "kind": "rows",
            "chatId": id,
            "rows": opened,
            "removed": [],
            "order": order,
            "meta": open.get("chat").cloned().unwrap_or(Value::Null),
            "hasMoreBefore": open.get("hasMoreBefore").and_then(Value::as_bool).unwrap_or(false),
        }),
    )
    .await?;
    let mut seq = start_seq;
    let mut seen_busy = false;
    let mut sent_title = open
        .get("chat")
        .and_then(|chat| chat.get("title"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let mut context_sent: Option<Value> = None;
    let mut context_at: Option<std::time::Instant> = None;
    loop {
        let watch = match backend.chat_watch(id) {
            Ok(Some(watch)) => watch,
            Ok(None) => {
                sse(
                    stream,
                    "error",
                    &json!({ "kind": "error", "error": "That conversation is not served here." }),
                )
                .await?;
                return Ok(());
            }
            Err(error) => {
                sse(stream, "error", &json!({ "kind": "error", "error": error })).await?;
                return Ok(());
            }
        };
        let chat = watch.get("chat").cloned().unwrap_or(Value::Null);
        let busy = chat.get("busy").and_then(Value::as_bool).unwrap_or(false);
        let title = chat.get("title").and_then(Value::as_str).unwrap_or_default();
        if title != sent_title {
            sent_title = title.to_string();
            sse(stream, "title", &json!({ "kind": "title", "chat": &chat })).await?;
            written = std::time::Instant::now();
        }
        if busy && !seen_busy {
            sse(stream, "started", &json!({ "kind": "started", "chat": &chat })).await?;
            written = std::time::Instant::now();
        }
        if !busy && seen_busy {
            sse(
                stream,
                "done",
                &json!({ "kind": "done", "chat": &chat, "running": false }),
            )
            .await?;
            written = std::time::Instant::now();
        }
        seen_busy = busy;
        // The meter fills while the turn runs; a reading is a whole-chat
        // estimate, so it is taken a few times a second at most.
        if busy
            && context_at.map_or(true, |at| at.elapsed() >= std::time::Duration::from_millis(900))
        {
            if let Ok(Some(context)) = backend.chat_context(id) {
                if context_sent.as_ref() != Some(&context) {
                    sse(
                        stream,
                        "context",
                        &json!({ "kind": "context", "context": &context }),
                    )
                    .await?;
                    context_sent = Some(context);
                    written = std::time::Instant::now();
                }
            }
            context_at = Some(std::time::Instant::now());
        }
        let (changes, next_seq, truncated) = backend.chat_changes(id, seq);
        seq = next_seq;
        if truncated {
            // The change ring dropped what this stream had not read yet: start
            // over from a fresh window, removing ids the new order no longer has.
            if let Ok(Some(fresh)) = backend.chat_open(id, ROWS_TAIL) {
                let fresh_rows = fresh.get("messages").cloned().unwrap_or(json!([]));
                let fresh_order: Vec<String> =
                    serde_json::from_value(fresh.get("order").cloned().unwrap_or(Value::Null))
                        .unwrap_or_default();
                let removed: Vec<String> = order
                    .iter()
                    .filter(|old| !fresh_order.contains(old))
                    .cloned()
                    .collect();
                order = fresh_order;
                let row_list = fresh_rows.as_array().cloned().unwrap_or_default();
                let (id_now, text_now) = answer_baseline(&row_list);
                answer_id = id_now;
                answer_text = text_now;
                sse(
                    stream,
                    "rows",
                    &json!({
                        "kind": "rows",
                        "chatId": id,
                        "rows": fresh_rows,
                        "removed": removed,
                        "order": order,
                        "meta": fresh.get("chat").cloned().unwrap_or(Value::Null),
                        "hasMoreBefore": fresh.get("hasMoreBefore").and_then(Value::as_bool).unwrap_or(false),
                    }),
                )
                .await?;
                written = std::time::Instant::now();
            }
        } else {
            for payload in changes {
                let rows = payload
                    .get("rows")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                if let Some(next_order) = payload
                    .get("order")
                    .cloned()
                    .and_then(|value| serde_json::from_value::<Vec<String>>(value).ok())
                {
                    order = next_order;
                }
                let mut frame = payload;
                frame["kind"] = json!("rows");
                sse(stream, "rows", &frame).await?;
                written = std::time::Instant::now();
                for row in &rows {
                    if row.get("role").and_then(Value::as_str) != Some("assistant") {
                        continue;
                    }
                    let row_id = row.get("id").and_then(Value::as_str).unwrap_or_default();
                    let content = row.get("content").and_then(Value::as_str).unwrap_or_default();
                    let streaming = row.get("status").and_then(Value::as_str) == Some("streaming");
                    if answer_id.as_deref() != Some(row_id) {
                        // A fresh round's placeholder: the rows frame above
                        // already carried its whole text, so no delta.
                        answer_id = Some(row_id.to_string());
                        answer_text = content.to_string();
                        continue;
                    }
                    if streaming
                        && content.len() > answer_text.len()
                        && content.starts_with(answer_text.as_str())
                    {
                        let delta = content[answer_text.len()..].to_string();
                        sse(
                            stream,
                            "delta",
                            &json!({ "kind": "delta", "id": row_id, "text": delta }),
                        )
                        .await?;
                        answer_text = content.to_string();
                        written = std::time::Instant::now();
                    } else if content != answer_text {
                        // Edited or rewritten in place: the rows frame is the
                        // whole truth; only the baseline moves.
                        answer_text = content.to_string();
                    }
                }
            }
        }
        if written.elapsed() >= STREAM_KEEPALIVE {
            stream.write_all(b": keep-alive

").await?;
            stream.flush().await?;
            written = std::time::Instant::now();
        }
        tokio::time::sleep(STREAM_TICK).await;
    }
}

/// One turn, written as it happens: `started` with the whole conversation the
/// first time a reply appears, `delta` with only the text that grew, `done` with
/// the authoritative list at the end.
///
/// The page used to ask for all of this every third of a second, which sent the
/// whole conversation back per tick. The answer is the same one; only the asking
/// is gone — the browser process keeps this response open and pushes each frame
/// to the page over mojom (`hook_channel.cc`, `ChatObserver`).
async fn stream_chat(
    stream: &mut tokio::net::TcpStream,
    backend: Arc<dyn ChannelBackend>,
    id: &str,
) -> std::io::Result<()> {
    // A dock that opened the chat with `chat-open` keeps rows: its stream
    // speaks `rows` frames and never sends the whole conversation, and it
    // stays open until the page lets go. An older page never sends
    // `chat-open`, so its stream below is unchanged.
    if backend.take_rows_watch(id) {
        return stream_rows(stream, backend, id).await;
    }
    // A chat this channel does not serve is a plain answer, not an open stream
    // that says nothing.
    let mut view = match backend.chat(id) {
        Ok(Some(view)) => view,
        Ok(None) => {
            return respond(
                stream,
                404,
                &json!({ "ok": false, "error": "That conversation is not served here." }),
            )
            .await
        }
        Err(error) => {
            return respond(stream, 500, &json!({ "ok": false, "error": error })).await
        }
    };

    stream
        .write_all(
            b"HTTP/1.1 200 OK\r\n\
              Content-Type: text/event-stream\r\n\
              Cache-Control: no-store\r\n\
              X-Accel-Buffering: no\r\n\
              Access-Control-Allow-Origin: *\r\n\
              Connection: close\r\n\r\n",
        )
        .await?;
    stream.flush().await?;

    // A conversation whose rows are still coming from the account: the stream
    // stays open (keep-alives only) until they are here, rather than ending on
    // an empty or half list the dock would draw as the whole chat.
    if !backend.chat_ready(id) {
        backend.nudge_chat(id);
    }
    let opened = std::time::Instant::now();
    let mut written = std::time::Instant::now();
    let mut seen_busy = false;
    let mut answer_id: Option<String> = None;
    let mut answer_text = String::new();
    // The meter's last reading, so only a change is sent: the page fills the
    // context bar while the turn runs, without a frame per tick that says the
    // same number. Throttled to a few readings a second while a turn runs and
    // silent when idle — the page asks for the idle reading once, through
    // `GET /chats/<id>/context`.
    let mut context_sent: Option<Value> = None;
    let mut context_at: Option<std::time::Instant> = None;
    // The name the page last saw. A mid-turn `set_title` sends one `title`
    // frame as soon as the store carries the new name, instead of leaving the
    // row `Untitled` until `done`.
    let mut sent_title = view
        .get("chat")
        .and_then(|chat| chat.get("title"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    loop {
        let (busy, messages, chat) = view_parts(&view);
        if busy {
            seen_busy = true;
        }

        let title = chat
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if title != sent_title {
            sent_title = title.to_string();
            sse(
                stream,
                "title",
                &json!({ "kind": "title", "chat": &chat }),
            )
            .await?;
        }

        // A running turn carries the conversation's live context as it grows.
        // A host with no estimate answers `None`, and the page draws no meter.
        if busy
            && context_at.map_or(true, |at| at.elapsed() >= std::time::Duration::from_millis(240))
        {
            if let Ok(Some(context)) = backend.chat_context(id) {
                if context_sent.as_ref() != Some(&context) {
                    sse(
                        stream,
                        "context",
                        &json!({ "kind": "context", "context": &context }),
                    )
                    .await?;
                    context_sent = Some(context);
                }
            }
            context_at = Some(std::time::Instant::now());
        }

        if let Some(reply) = messages
            .iter()
            .rev()
            .find(|message| message["role"] == "assistant")
        {
            let reply_id = reply["id"].as_str().unwrap_or_default().to_string();
            let text = reply["content"].as_str().unwrap_or_default();
            if answer_id.as_deref() != Some(reply_id.as_str()) {
                // A reply the page has not seen: it needs the list, not a suffix.
                sse(
                    stream,
                    "started",
                    &json!({ "kind": "started", "chat": &chat, "messages": &messages }),
                )
                .await?;
                answer_id = Some(reply_id);
                answer_text = text.to_string();
                written = std::time::Instant::now();
            } else if text.len() > answer_text.len() && text.starts_with(&answer_text) {
                let delta = text[answer_text.len()..].to_string();
                sse(
                    stream,
                    "delta",
                    &json!({ "kind": "delta", "id": reply_id, "text": delta }),
                )
                .await?;
                answer_text = text.to_string();
                written = std::time::Instant::now();
            } else if text != answer_text {
                // Not append-only (an edited or rewritten reply): send it whole.
                sse(
                    stream,
                    "started",
                    &json!({ "kind": "started", "chat": &chat, "messages": &messages }),
                )
                .await?;
                answer_text = text.to_string();
                written = std::time::Instant::now();
            }
        }

        if !backend.chat_ready(id) {
            backend.nudge_chat(id);
        }
        // The end carries the authoritative list, so whatever a delta missed is
        // drawn once more and only once.
        if !busy
            && backend.chat_ready(id)
            && (seen_busy || answer_id.is_some() || opened.elapsed() >= STREAM_GRACE)
        {
            sse(
                stream,
                "done",
                &json!({ "kind": "done", "chat": &chat, "messages": &messages }),
            )
            .await?;
            return Ok(());
        }

        if written.elapsed() >= STREAM_KEEPALIVE {
            stream.write_all(b": keep-alive\n\n").await?;
            stream.flush().await?;
            written = std::time::Instant::now();
        }

        tokio::time::sleep(STREAM_TICK).await;
        view = match backend.chat(id) {
            Ok(Some(view)) => view,
            Ok(None) => {
                sse(
                    stream,
                    "error",
                    &json!({ "kind": "error", "error": "That conversation is not served here." }),
                )
                .await?;
                return Ok(());
            }
            Err(error) => {
                sse(stream, "error", &json!({ "kind": "error", "error": error })).await?;
                return Ok(());
            }
        };
    }
}

fn reason_for(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Internal Server Error",
    }
}

async fn handle(
    mut stream: tokio::net::TcpStream,
    token: &str,
    backend: Arc<dyn ChannelBackend>,
) -> std::io::Result<()> {
    let Some(request) = read_request(&mut stream).await? else {
        return respond(
            &mut stream,
            400,
            &json!({ "ok": false, "error": "Malformed request." }),
        )
        .await;
    };

    // A liveness probe, so the browser can tell a stale descriptor from a live
    // one without a credential.
    if request.method == "GET" && request.path == "/health" {
        return respond(
            &mut stream,
            200,
            &json!({
                "ok": true,
                "product": backend.product(),
                "version": backend.version(),
                "signedIn": backend.signed_in(),
            }),
        )
        .await;
    }

    if request.token() != Some(token) {
        return respond(
            &mut stream,
            403,
            &json!({ "ok": false, "error": "The channel needs its token." }),
        )
        .await;
    }
    let segments: Vec<&str> = request.path.trim_start_matches('/').split('/').collect();

    // Signing in is the one thing the browser may ask while signed out: it is
    // the page that shows the code, and the app that polls for the approval.
    // Everything below this block needs a session.
    match (request.method.as_str(), segments.as_slice()) {
        ("GET", ["auth", "status"]) => {
            return respond(
                &mut stream,
                200,
                &json!({ "ok": true, "signIn": backend.sign_in_state() }),
            )
            .await;
        }
        ("POST", ["auth", "cancel"]) => {
            backend.cancel_sign_in();
            return respond(&mut stream, 200, &json!({ "ok": true })).await;
        }
        ("POST", ["auth", "start"]) => {
            return match backend.start_sign_in().await {
                Ok(view) => {
                    respond(&mut stream, 202, &json!({ "ok": true, "signIn": view })).await
                }
                Err(error) => {
                    respond(&mut stream, 400, &json!({ "ok": false, "error": error })).await
                }
            };
        }
        _ => {}
    }

    // Everything below needs a session: a signed-out machine has no window into
    // a previous account's chats.
    if !backend.signed_in() {
        return respond(
            &mut stream,
            403,
            &json!({ "ok": false, "error": "Sign in to Hook first." }),
        )
        .await;
    }

    match (request.method.as_str(), segments.as_slice()) {
        // How the dock draws a turn. Append-only like every route here: a host
        // that does not know it is an older Hook, and the page keeps the simple
        // view rather than failing to draw.
        ("GET", ["settings"]) => match backend.settings().await {
            Ok(settings) => respond_ok(&mut stream, settings).await,
            Err(error) => {
                respond(&mut stream, 500, &json!({ "ok": false, "error": error })).await
            }
        },
        // The browser's Settings page writes the product's own preferences:
        // theme, advanced mode, compaction. The same settings.json and account
        // preference the desktop's Settings sheet changes.
        ("POST", ["settings"]) => {
            let patch: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
            if !patch.is_object() {
                respond(
                    &mut stream,
                    400,
                    &json!({ "ok": false, "error": "Send a JSON object of settings to change." }),
                )
                .await
            } else {
                match backend.set_settings(&patch).await {
                    Ok(settings) => respond_ok(&mut stream, settings).await,
                    Err(error) => {
                        respond(&mut stream, 400, &json!({ "ok": false, "error": error })).await
                    }
                }
            }
        }
        // The Settings page's other writes and reads: memory, sync, the model
        // endpoints, signing out. One route with an action name so the channel
        // stays a small list of verbs.
        ("POST", ["settings", "action"]) => {
            let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
            let action = body.get("action").and_then(Value::as_str).unwrap_or_default();
            if action.is_empty() {
                respond(
                    &mut stream,
                    400,
                    &json!({ "ok": false, "error": "Name the settings action." }),
                )
                .await
            } else {
                let payload = body.get("body").cloned().unwrap_or(Value::Null);
                match backend.settings_action(action, &payload).await {
                    Ok(Some(answer)) => respond_ok(&mut stream, answer).await,
                    Ok(None) => {
                        respond(
                            &mut stream,
                            404,
                            &json!({ "ok": false, "error": "No such settings action on this host." }),
                        )
                        .await
                    }
                    Err(error) => {
                        respond(&mut stream, 400, &json!({ "ok": false, "error": error })).await
                    }
                }
            }
        }
        // One picture attached to a conversation, as a data URL the dock draws.
        ("GET", ["chats", id, "images", attachment]) => {
            match backend.read_image(id, attachment) {
                Ok(Some(url)) => {
                    respond(&mut stream, 200, &json!({ "ok": true, "url": url })).await
                }
                Ok(None) => {
                    respond(
                        &mut stream,
                        404,
                        &json!({ "ok": false, "error": "That picture is not in this conversation." }),
                    )
                    .await
                }
                Err(error) => {
                    respond(&mut stream, 500, &json!({ "ok": false, "error": error })).await
                }
            }
        }
        // The dock's model picker: the same list the chat window's picker has,
        // because Hook Browser has no Settings sheet of its own. A host that
        // predates the route answers no such route, and the page draws no picker.
        ("GET", ["models"]) => match backend.models().await {
            Ok(Some(models)) => {
                respond(&mut stream, 200, &json!({ "ok": true, "models": models })).await
            }
            Ok(None) => {
                respond(
                    &mut stream,
                    404,
                    &json!({ "ok": false, "error": "No such route." }),
                )
                .await
            }
            Err(error) => {
                respond(&mut stream, 500, &json!({ "ok": false, "error": error })).await
            }
        },
        // The model the next conversation starts with, when the dock has no
        // conversation open yet to carry the choice on.
        ("POST", ["model"]) => {
            let body: ModelBody = match serde_json::from_slice(&request.body) {
                Ok(body) => body,
                Err(error) => {
                    return respond(
                        &mut stream,
                        400,
                        &json!({ "ok": false, "error": format!("Bad body: {error}") }),
                    )
                    .await;
                }
            };
            match backend.choose_model(None, body.model.as_deref()) {
                Ok(()) => respond(&mut stream, 200, &json!({ "ok": true })).await,
                Err(error) => {
                    respond(&mut stream, 400, &json!({ "ok": false, "error": error })).await
                }
            }
        }
        ("GET", ["chats"]) => match backend.chats() {
            Ok(chats) => respond(&mut stream, 200, &json!({ "ok": true, "chats": chats })).await,
            Err(error) => respond(&mut stream, 500, &json!({ "ok": false, "error": error })).await,
        },
        ("GET", ["chats", id]) => match backend.chat(id) {
            Ok(Some(view)) => {
                respond(&mut stream, 200, &json!({ "ok": true, "view": view })).await
            }
            Ok(None) => respond(
                &mut stream,
                404,
                &json!({ "ok": false, "error": "That conversation is not served here." }),
            )
            .await,
            Err(error) => respond(&mut stream, 500, &json!({ "ok": false, "error": error })).await,
        },
        ("GET", ["chats", id, "context"]) => match backend.chat_context(id) {
            Ok(Some(context)) => {
                respond(&mut stream, 200, &json!({ "ok": true, "context": context })).await
            }
            Ok(None) => respond(
                &mut stream,
                404,
                &json!({ "ok": false, "error": "This conversation has no context to measure." }),
            )
            .await,
            Err(error) => respond(&mut stream, 500, &json!({ "ok": false, "error": error })).await,
        },
        // The model this conversation answers with, and this product's default
        // for the next one — one pick, as the chat window's picker does.
        ("POST", ["chats", id, "model"]) => {
            let body: ModelBody = match serde_json::from_slice(&request.body) {
                Ok(body) => body,
                Err(error) => {
                    return respond(
                        &mut stream,
                        400,
                        &json!({ "ok": false, "error": format!("Bad body: {error}") }),
                    )
                    .await;
                }
            };
            match backend.choose_model(Some(id), body.model.as_deref()) {
                Ok(()) => respond(&mut stream, 200, &json!({ "ok": true })).await,
                Err(error) => {
                    respond(&mut stream, 400, &json!({ "ok": false, "error": error })).await
                }
            }
        }
        ("POST", ["chats"]) => match backend.create() {
            Ok(id) => respond(&mut stream, 202, &json!({ "ok": true, "chatId": id })).await,
            Err(error) => respond(&mut stream, 500, &json!({ "ok": false, "error": error })).await,
        },
        ("POST", ["chats", id, "send"]) => {
            let body: SendBody = match serde_json::from_slice(&request.body) {
                Ok(body) => body,
                Err(error) => {
                    return respond(
                        &mut stream,
                        400,
                        &json!({ "ok": false, "error": format!("Bad body: {error}") }),
                    )
                    .await;
                }
            };
            match backend.send(id, body.text.trim(), &body.context) {
                Ok(()) => {
                    respond(&mut stream, 202, &json!({ "ok": true, "chatId": id })).await
                }
                Err(error) => {
                    respond(&mut stream, 400, &json!({ "ok": false, "error": error })).await
                }
            }
        }
        // Hook Browser asking for page work: the queue `browser.rs` fills when a
        // chat somewhere on the account reads a tab on this machine. Signed in,
        // like every other route below the gate: a signed-out browser has no
        // dock to read for.
        ("GET", ["browser", "tasks"]) => {
            let task = backend
                .browser_task(std::time::Duration::from_secs(10))
                .await;
            respond(&mut stream, 200, &json!({ "ok": true, "task": task })).await
        }
        ("POST", ["browser", "tasks", id]) => {
            let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
            backend.browser_answer(id, &body);
            respond(&mut stream, 200, &json!({ "ok": true })).await
        }
        // A script the host left in the queue is running in the browser's page,
        // and it has called an API function. The answer is the host's — this is
        // the route that keeps a script's policy in the process that holds it,
        // and the page's sandbox merely waiting on it.
        ("POST", ["browser", "runtime", id, "call"]) => {
            let body: Value = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
            let name = body
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let args = body.get("args").cloned().unwrap_or(Value::Null);
            if name.is_empty() {
                respond(
                    &mut stream,
                    400,
                    &json!({ "ok": false, "error": "The call did not name a function." }),
                )
                .await
            } else {
                // Nested on purpose. A script's envelope is `{ok, value | error}`,
                // the same shape a *route* uses for its own refusal — and the
                // channel's client reads a top-level `{"ok":false}` as "the request
                // was refused" and hands the page nothing. The answer therefore
                // travels inside the route's own `ok`, and the page unwraps it.
                let answer = backend.browser_call(id, &name, &args).await;
                respond(&mut stream, 200, &json!({ "ok": true, "answer": answer })).await
            }
        }
        // One turn, as it is written: the dock holds this response open and is
        // pushed each change, instead of asking for the whole conversation every
        // third of a second (`stream_chat`).
        ("GET", ["chats", id, "events"]) => stream_chat(&mut stream, backend, id).await,
        // Stop a turn wherever it runs. The answer says whether an engine was
        // really told to stop — a stream here (or another process's, or
        // another machine's, awaited over `turn.stop`) — and names the machine
        // the stop was handed to when it ran elsewhere, so the page clears its
        // spinner and says so instead of spinning for a turn that is over.
        ("POST", ["chats", id, "stop"]) => match backend.stop(id).await {
            Ok(outcome) => {
                let mut body = serde_json::to_value(&outcome).unwrap_or_else(|_| json!({}));
                if let Some(object) = body.as_object_mut() {
                    object.insert("ok".into(), json!(true));
                }
                respond(&mut stream, 200, &body).await
            }
            Err(error) => respond(&mut stream, 400, &json!({ "ok": false, "error": error })).await,
        },
        _ => {
            respond(
                &mut stream,
                404,
                &json!({ "ok": false, "error": "No such route." }),
            )
            .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    struct Fake {
        signed_in: AtomicBool,
        /// A turn that grows while something watches it: `chat` hands out one
        /// more letter of it per read, and stays busy until the last.
        growing: AtomicBool,
        turns: AtomicUsize,
        /// The last model pick the dock made: (chat id, model).
        chosen_model: Mutex<Option<(Option<String>, Option<String>)>>,
        /// What a Stop answers: `(stopped, owner)`, or the sentence a stop
        /// that could not be delivered fails with.
        stop_answer: Mutex<Result<(bool, Option<String>), String>>,
        /// The rows-mode state a `chat-open` test drives: the chat as the
        /// dock would draw it, and the change payloads after the open.
        rows: Mutex<RowsFake>,
    }

    struct RowsFake {
        watched: bool,
        title: String,
        busy: bool,
        /// The rows the open window holds, in order.
        messages: Vec<Value>,
        /// The change payloads after the open, in order.
        log: Vec<Value>,
    }

    impl Fake {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                signed_in: AtomicBool::new(true),
                growing: AtomicBool::new(false),
                turns: AtomicUsize::new(0),
                chosen_model: Mutex::new(None),
                stop_answer: Mutex::new(Ok((true, None))),
                rows: Mutex::new(RowsFake {
                    watched: false,
                    title: "First".into(),
                    busy: false,
                    messages: Vec::new(),
                    log: Vec::new(),
                }),
            })
        }

        fn growing() -> Arc<Self> {
            let fake = Self::new();
            fake.growing.store(true, Ordering::SeqCst);
            fake
        }

        fn rows_chat(rows: &RowsFake) -> Value {
            json!({
                "id": "c1",
                "title": rows.title,
                "updatedAt": 1,
                "busy": rows.busy,
                "unsynced": false,
                "model": "",
            })
        }

        fn rows_order(rows: &RowsFake) -> Vec<String> {
            rows.messages
                .iter()
                .filter_map(|row| row.get("id").and_then(Value::as_str).map(str::to_string))
                .collect()
        }
    }

    const PENDING: &str = r#"{"signedIn":false,"state":"pending","userCode":"K7QM-2XPD","verificationUrl":"https://hookcode.io/authorize"}"#;

    impl ChannelBackend for Fake {
        fn product(&self) -> &'static str {
            "chat"
        }
        fn version(&self) -> String {
            "0.0.0-test".into()
        }
        fn signed_in(&self) -> bool {
            self.signed_in.load(Ordering::SeqCst)
        }
        fn advanced_mode(&self) -> bool {
            true
        }
        fn chats(&self) -> Result<Value, String> {
            Ok(json!([
                { "id": "c1", "title": "First", "updatedAt": 1, "busy": false, "unsynced": false }
            ]))
        }
        fn chat(&self, id: &str) -> Result<Option<Value>, String> {
            if id != "c1" {
                return Ok(None);
            }
            if self.growing.load(Ordering::SeqCst) {
                // "abcdef" a letter at a time, busy until the last one: what a
                // stream is supposed to turn into one `delta` per tick.
                let letters = self.turns.fetch_add(1, Ordering::SeqCst).min(6);
                let busy = letters < 6;
                let text = "abcdef".get(..letters).unwrap_or_default();
                // The agent renames the chat partway through the turn.
                let title = if letters < 2 { "First" } else { "Renamed" };
                return Ok(Some(json!({
                    "chat": { "id": "c1", "title": title, "updatedAt": 1, "busy": busy, "unsynced": false },
                    "messages": [
                        { "id": "m1", "role": "user", "content": "hello", "status": "complete", "hidden": false, "error": null },
                        { "id": "m2", "role": "assistant", "content": text, "status": "streaming", "hidden": false, "error": null },
                    ],
                })));
            }
            Ok(Some(json!({
                "chat": { "id": "c1", "title": "First", "updatedAt": 1, "busy": false, "unsynced": false },
                "messages": [ {
                    "id": "m1", "role": "user", "content": "hello", "status": "complete", "hidden": false, "error": null,
                    "attachments": [ { "id": "pic_a", "mime": "image/png", "width": 10, "height": 20 } ],
                } ],
            })))
        }
        fn chat_open(&self, id: &str, _limit: usize) -> Result<Option<Value>, String> {
            if id != "c1" {
                return Ok(None);
            }
            let rows = self.rows.lock().unwrap();
            Ok(Some(json!({
                "chat": Self::rows_chat(&rows),
                "messages": rows.messages,
                "hasMoreBefore": false,
                "ordered": true,
                "order": Self::rows_order(&rows),
            })))
        }

        fn chat_before(
            &self,
            id: &str,
            _before: &str,
            _limit: usize,
        ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, String>> + Send + '_>> {
            let known = id == "c1";
            Box::pin(async move {
                if !known {
                    return Ok(None);
                }
                Ok(Some(json!({ "messages": [], "hasMoreBefore": false })))
            })
        }

        fn take_rows_watch(&self, id: &str) -> bool {
            if id != "c1" {
                return false;
            }
            let mut rows = self.rows.lock().unwrap();
            std::mem::replace(&mut rows.watched, false)
        }

        fn chat_watch(&self, id: &str) -> Result<Option<Value>, String> {
            if id != "c1" {
                return Ok(None);
            }
            let rows = self.rows.lock().unwrap();
            Ok(Some(json!({
                "chat": Self::rows_chat(&rows),
                "seq": rows.log.len() as u64,
            })))
        }

        fn chat_changes(&self, id: &str, since: u64) -> (Vec<Value>, u64, bool) {
            if id != "c1" {
                return (Vec::new(), since, false);
            }
            let rows = self.rows.lock().unwrap();
            let events = rows.log.iter().skip(since as usize).cloned().collect();
            (events, rows.log.len() as u64, false)
        }

        fn chat_order(&self, id: &str) -> Vec<String> {
            if id != "c1" {
                return Vec::new();
            }
            Self::rows_order(&self.rows.lock().unwrap())
        }

        fn settings_action(
            &self,
            action: &str,
            body: &Value,
        ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, String>> + Send + '_>> {
            let action = action.to_string();
            let body = body.clone();
            Box::pin(async move {
                match action.as_str() {
                    "chat-open" => {
                        let id = body
                            .get("chatId")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        let view = self.chat_open(&id, 30)?;
                        if view.is_some() {
                            self.rows.lock().unwrap().watched = true;
                        }
                        Ok(view)
                    }
                    "chat-before" => {
                        let id = body
                            .get("chatId")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_string();
                        self.chat_before(&id, "m1", 40).await
                    }
                    _ => Ok(None),
                }
            })
        }

        fn models(
            &self,
        ) -> Pin<Box<dyn Future<Output = Result<Option<Value>, String>> + Send + '_>>
        {
            Box::pin(async {
                Ok(Some(json!({
                    "model": null,
                    "thinking": null,
                    "providers": [
                        { "id": "groq", "name": "Groq", "model": "llama", "models": ["llama", "mixtral"] }
                    ],
                    "catalogue": null,
                    "credits": null,
                })))
            })
        }

        fn choose_model(&self, id: Option<&str>, model: Option<&str>) -> Result<(), String> {
            // The real checks live in `save_chat_model` and `Settings::set_model`;
            // the fake keeps the same shape rule so a malformed ref is refused
            // here the way the live host refuses it.
            if let Some(value) = model {
                if !value.contains('/') {
                    return Err("A model is named `provider/model`.".into());
                }
            }
            *self.chosen_model.lock().unwrap() = Some((
                id.map(str::to_string),
                model.map(str::to_string),
            ));
            Ok(())
        }

        fn create(&self) -> Result<String, String> {
            Ok("c2".into())
        }
        fn read_image(&self, id: &str, attachment: &str) -> Result<Option<String>, String> {
            if id == "c1" && attachment == "pic_a" {
                return Ok(Some("data:image/png;base64,AAAA".into()));
            }
            Ok(None)
        }
        fn browser_task(
            &self,
            _wait: std::time::Duration,
        ) -> Pin<Box<dyn Future<Output = Option<Value>> + Send + '_>> {
            Box::pin(async { None })
        }

        fn browser_answer(&self, _id: &str, _body: &Value) {}

        fn browser_call(
            &self,
            run: &str,
            name: &str,
            args: &Value,
        ) -> Pin<Box<dyn Future<Output = Value> + Send + '_>> {
            // The fake host refuses what a browser cannot do and echoes what it
            // can, which is exactly what the real one answers a page.
            let run = run.to_string();
            let name = name.to_string();
            let args = args.clone();
            Box::pin(async move {
                if run.is_empty() {
                    return json!({ "ok": false, "error": { "kind": "failed", "message": "no run" } });
                }
                if name.starts_with("fs.") {
                    return json!({ "ok": false, "error": {
                        "kind": "denied",
                        "message": "this machine has no project folder",
                        "function": name,
                    }});
                }
                json!({ "ok": true, "value": { "called": name, "args": args } })
            })
        }

        fn send(&self, id: &str, text: &str, _context: &str) -> Result<(), String> {
            if id != "c1" {
                return Err("unknown chat".into());
            }
            if text.is_empty() {
                return Err("Message is empty".into());
            }
            Ok(())
        }
        fn stop(
            &self,
            _id: &str,
        ) -> Pin<Box<dyn Future<Output = Result<crate::session::StopOutcome, String>> + Send + '_>>
        {
            let answer = self.stop_answer.lock().unwrap().clone();
            Box::pin(async move {
                answer.map(|(stopped, owner)| crate::session::StopOutcome { stopped, owner })
            })
        }
        fn sign_in_state(&self) -> Value {
            if self.signed_in() {
                json!({ "signedIn": true, "state": "signed_in" })
            } else {
                serde_json::from_str(PENDING).unwrap_or(Value::Null)
            }
        }
        fn start_sign_in(
            &self,
        ) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send + '_>> {
            Box::pin(async move { Ok(serde_json::from_str(PENDING).unwrap_or(Value::Null)) })
        }
        fn cancel_sign_in(&self) {}
    }

    /// Bind the server against a fake backend and return (port, token).
    fn serve(backend: Arc<dyn ChannelBackend>) -> (u16, String) {
        let channel = Arc::new(Channel::with_token("test-token"));
        let port = channel.bind_and_serve(backend).expect("bind");
        std::mem::forget(channel);
        (port, "test-token".into())
    }

    async fn get(port: u16, path: &str, token: Option<&str>) -> (u16, Value) {
        call(port, "GET", path, token, None).await
    }

    async fn call(
        port: u16,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Option<&str>,
    ) -> (u16, Value) {
        use tokio::io::AsyncBufReadExt;
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect");
        let mut request = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n");
        if let Some(token) = token {
            request.push_str(&format!("Authorization: Bearer {token}\r\n"));
        }
        let body = body.unwrap_or("");
        request.push_str(&format!("Content-Length: {}\r\n\r\n{body}", body.len()));
        stream.write_all(request.as_bytes()).await.expect("write");

        let mut reader = tokio::io::BufReader::new(stream);
        let mut status_line = String::new();
        reader.read_line(&mut status_line).await.expect("status");
        let status = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|code| code.parse().ok())
            .unwrap_or(0);
        let mut length = 0usize;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).await.expect("header");
            if line == "\r\n" || line.is_empty() {
                break;
            }
            if let Some((key, value)) = line.split_once(':') {
                if key.eq_ignore_ascii_case("content-length") {
                    length = value.trim().parse().unwrap_or(0);
                }
            }
        }
        let mut payload = vec![0u8; length];
        use tokio::io::AsyncReadExt as _;
        reader.read_exact(&mut payload).await.expect("body");
        (status, serde_json::from_slice(&payload).unwrap_or(Value::Null))
    }

    /// Read a response that declares no body length: until the server closes.
    async fn stream(port: u16, path: &str, token: Option<&str>) -> (u16, String) {
        use tokio::io::AsyncReadExt as _;
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect");
        let mut request = format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1\r\n");
        if let Some(token) = token {
            request.push_str(&format!("Authorization: Bearer {token}\r\n"));
        }
        request.push_str("Content-Length: 0\r\n\r\n");
        socket.write_all(request.as_bytes()).await.expect("write");
        let mut raw = String::new();
        socket.read_to_string(&mut raw).await.expect("read");
        let status = raw
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse().ok())
            .unwrap_or(0);
        (status, raw)
    }

    #[tokio::test]
    async fn a_picture_is_read_by_its_attachment_and_only_for_its_chat() {
        let (port, token) = serve(Fake::new());

        // The message names the attachment; the dock asks for its bytes by id.
        let (status, body) = get(port, "/chats/c1", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["view"]["messages"][0]["attachments"][0]["id"], "pic_a");
        assert_eq!(body["view"]["messages"][0]["attachments"][0]["mime"], "image/png");

        let (status, body) = get(port, "/chats/c1/images/pic_a", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["url"], "data:image/png;base64,AAAA");

        // An attachment that is not in that conversation is a 404, not an error.
        let (status, _) = get(port, "/chats/c1/images/missing", Some(&token)).await;
        assert_eq!(status, 404);
        let (status, _) = get(port, "/chats/nope/images/pic_a", Some(&token)).await;
        assert_eq!(status, 404);
        // And the route needs the channel's token like every other.
        let (status, _) = get(port, "/chats/c1/images/pic_a", None).await;
        assert_eq!(status, 403);
    }

    #[tokio::test]
    async fn settings_still_answers_advanced_mode_and_refuses_a_write_from_an_old_host() {
        let (port, token) = serve(Fake::new());
        let (status, body) = get(port, "/settings", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
        assert_eq!(body["advancedMode"], true);

        // The fake answers only the default: the view and no write.
        let (status, body) = call(port, "POST", "/settings", Some(&token), Some(r#"{"theme":"dark"}"#)).await;
        assert_eq!(status, 400);
        assert!(body["error"].as_str().unwrap_or_default().contains("cannot change settings"));

        let (status, _) = call(port, "POST", "/settings/action", Some(&token), Some(r#"{"action":"sync","body":{}}"#)).await;
        assert_eq!(status, 404);
    }

    #[tokio::test]
    async fn a_turn_streams_its_text_instead_of_being_asked_for() {
        let (port, token) = serve(Fake::growing());
        let (status, raw) = stream(port, "/chats/c1/events", Some(&token)).await;
        assert_eq!(status, 200, "{raw}");
        assert!(raw.contains("Content-Type: text/event-stream"), "{raw}");
        // The first frame is the reply the page has not seen, then only what grew.
        assert!(raw.contains("event: started"), "{raw}");
        assert!(raw.contains("\"kind\":\"delta\""), "{raw}");
        assert!(raw.contains("\"text\":\"f\""), "{raw}");
        // A name set during the turn arrives on its own frame, before `done`.
        let title_at = raw.find("event: title").unwrap_or_else(|| panic!("{raw}"));
        let done_at = raw.find("event: done").unwrap_or_else(|| panic!("{raw}"));
        assert!(title_at < done_at, "{raw}");
        assert!(raw.contains("\"title\":\"Renamed\""), "{raw}");
        // And the end carries the finished transcript, once.
        assert_eq!(raw.matches("event: done").count(), 1, "{raw}");
        assert!(raw.contains("\"content\":\"abcdef\""), "{raw}");
    }

    /// Read a live SSE response until `needle` shows up, or the deadline runs
    /// out; true when it did.
    async fn read_until(
        socket: &mut tokio::net::TcpStream,
        seen: &mut String,
        needle: &str,
        within: std::time::Duration,
    ) -> bool {
        use tokio::io::AsyncReadExt as _;
        let deadline = tokio::time::Instant::now() + within;
        while !seen.contains(needle) {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                return false;
            }
            let mut buf = [0u8; 4096];
            match tokio::time::timeout(left, socket.read(&mut buf)).await {
                Ok(Ok(0)) | Err(_) => return seen.contains(needle),
                Ok(Ok(n)) => seen.push_str(&String::from_utf8_lossy(&buf[..n])),
                Ok(Err(_)) => return seen.contains(needle),
            }
        }
        true
    }

    #[tokio::test]
    async fn a_rows_dock_opens_on_a_page_and_follows_changed_rows_only() {
        let fake = Fake::new();
        let (port, token) = serve(fake.clone());

        // The dock opens the chat the way its page does: chat-open over the
        // settings-action tunnel. That marks the stream behind it for rows.
        let (status, body) = call(
            port,
            "POST",
            "/settings/action",
            Some(&token),
            Some(r#"{"action":"chat-open","body":{"chatId":"c1","limit":30}}"#),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["ok"], true);
        assert_eq!(body["messages"], json!([]));
        assert_eq!(body["hasMoreBefore"], false);
        assert_eq!(body["chat"]["title"], "First");
        assert_eq!(body["order"], json!([]));

        // A page of older history goes through the same tunnel.
        let (status, body) = call(
            port,
            "POST",
            "/settings/action",
            Some(&token),
            Some(r#"{"action":"chat-before","body":{"chatId":"c1","beforeId":"m1","limit":40}}"#),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(body["messages"], json!([]));
        assert_eq!(body["hasMoreBefore"], false);

        // The stream the page opens right behind it speaks rows.
        let mut socket = tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect");
        let request = format!(
            "GET /chats/c1/events HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\nContent-Length: 0\r\n\r\n"
        );
        socket.write_all(request.as_bytes()).await.expect("write");
        let mut seen = String::new();
        assert!(
            read_until(&mut socket, &mut seen, "\"kind\":\"rows\"", std::time::Duration::from_secs(2)).await,
            "{seen}"
        );
        assert!(seen.contains("\"chatId\":\"c1\""), "{seen}");
        assert!(seen.contains("\"title\":\"First\""), "{seen}");
        assert!(!seen.contains("event: done"), "an idle subscription does not end: {seen}");

        // A turn: the user row and the reply placeholder.
        let user = json!({"id":"m1","role":"user","content":"hi","status":"complete"});
        let placeholder = json!({"id":"m2","role":"assistant","content":"","status":"streaming"});
        {
            let mut rows = fake.rows.lock().unwrap();
            rows.busy = true;
            rows.messages = vec![user.clone(), placeholder.clone()];
            rows.log.push(json!({
                "chatId": "c1",
                "rows": [user, placeholder],
                "removed": [],
                "order": ["m1", "m2"],
                "meta": { "id": "c1", "title": "First", "updatedAt": 1, "busy": true, "unsynced": false, "model": "" },
            }));
        }
        assert!(
            read_until(&mut socket, &mut seen, "\"kind\":\"started\"", std::time::Duration::from_secs(2)).await,
            "{seen}"
        );
        assert!(seen.contains("\"id\":\"m1\""), "{seen}");

        // The placeholder's text grows on disk: the rows frame carries the row
        // and a delta carries only the new suffix.
        {
            let mut rows = fake.rows.lock().unwrap();
            let mut grown = placeholder.clone();
            grown["content"] = json!("hel");
            rows.messages[1] = grown.clone();
            rows.log.push(json!({ "chatId": "c1", "rows": [grown], "removed": [] }));
        }
        assert!(
            read_until(&mut socket, &mut seen, "\"text\":\"hel\"", std::time::Duration::from_secs(2)).await,
            "{seen}"
        );
        {
            let mut rows = fake.rows.lock().unwrap();
            let mut grown = placeholder.clone();
            grown["content"] = json!("hello");
            rows.messages[1] = grown.clone();
            rows.log.push(json!({ "chatId": "c1", "rows": [grown], "removed": [] }));
        }
        assert!(
            read_until(&mut socket, &mut seen, "\"text\":\"lo\"", std::time::Duration::from_secs(2)).await,
            "{seen}"
        );
        let delta_at = seen.find("\"kind\":\"delta\"").unwrap_or_else(|| panic!("{seen}"));

        // The turn ends: the settled row, and `done` with running false.
        {
            let mut rows = fake.rows.lock().unwrap();
            let mut settled = placeholder.clone();
            settled["content"] = json!("hello");
            settled["status"] = json!("complete");
            rows.messages[1] = settled.clone();
            rows.busy = false;
            rows.log.push(json!({ "chatId": "c1", "rows": [settled], "removed": [] }));
        }
        assert!(
            read_until(&mut socket, &mut seen, "\"kind\":\"done\"", std::time::Duration::from_secs(2)).await,
            "{seen}"
        );
        assert!(seen.contains("\"running\":false"), "{seen}");
        assert!(seen.find("\"kind\":\"done\"").unwrap() > delta_at, "{seen}");
        // No whole conversation list ever travels in a rows stream.
        assert!(!seen.contains("\"messages\""), "{seen}");

        // The subscription stays open after the turn: a rename still arrives.
        {
            let mut rows = fake.rows.lock().unwrap();
            rows.title = "Renamed".into();
        }
        assert!(
            read_until(&mut socket, &mut seen, "\"kind\":\"title\"", std::time::Duration::from_secs(2)).await,
            "{seen}"
        );
        drop(socket);
    }

    #[tokio::test]
    async fn a_stream_for_a_chat_it_does_not_serve_is_a_404() {
        let (port, token) = serve(Fake::new());
        let (status, _) = stream(port, "/chats/nope/events", Some(&token)).await;
        assert_eq!(status, 404);
    }

    #[tokio::test]
    async fn a_stream_needs_the_token_like_every_other_route() {
        let (port, _) = serve(Fake::growing());
        let (status, _) = stream(port, "/chats/c1/events", None).await;
        assert_eq!(status, 403);
    }

    #[tokio::test]
    async fn health_needs_no_token_and_reports_the_product() {
        let (port, _) = serve(Fake::new());
        let (status, body) = get(port, "/health", None).await;
        assert_eq!(status, 200);
        assert_eq!(body["product"], "chat");
        assert_eq!(body["signedIn"], true);
    }

    #[tokio::test]
    async fn every_route_but_health_needs_the_token() {
        let (port, _) = serve(Fake::new());
        let (status, _) = get(port, "/chats", None).await;
        assert_eq!(status, 403);
        let (status, _) = get(port, "/chats", Some("wrong")).await;
        assert_eq!(status, 403);
    }

    #[tokio::test]
    async fn a_signed_out_app_serves_nothing() {
        let fake = Fake::new();
        fake.signed_in.store(false, Ordering::SeqCst);
        let channel = Arc::new(Channel::with_token("t"));
        let port = channel
            .bind_and_serve(fake as Arc<dyn ChannelBackend>)
            .expect("bind");
        std::mem::forget(channel);
        let (status, body) = get(port, "/chats", Some("t")).await;
        assert_eq!(status, 403);
        assert_eq!(body["error"], "Sign in to Hook first.");
    }

    #[tokio::test]
    async fn signing_in_is_the_one_route_a_signed_out_machine_can_use() {
        let fake = Fake::new();
        fake.signed_in.store(false, Ordering::SeqCst);
        let (port, token) = serve(fake);

        // Signed out: the code, and the code alone.
        let (status, body) = get(port, "/auth/status", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["signIn"]["state"], "pending");
        assert_eq!(body["signIn"]["userCode"], "K7QM-2XPD");

        let (status, body) = call(port, "POST", "/auth/start", Some(&token), Some("{}")).await;
        assert_eq!(status, 202);
        assert_eq!(body["signIn"]["userCode"], "K7QM-2XPD");

        // The same machine still has no chats: the gate is only opened for
        // signing in.
        let (status, body) = get(port, "/chats", Some(&token)).await;
        assert_eq!(status, 403);
        assert!(body["error"].as_str().unwrap_or_default().contains("Sign in"));
    }

    #[tokio::test]
    async fn a_script_in_the_page_asks_the_host_to_answer_its_calls() {
        let (port, token) = serve(Fake::new());

        // Signed out, a page cannot borrow the host's policy and tools.
        let (status, _) = call(
            port,
            "POST",
            "/browser/runtime/run1/call",
            None,
            Some(r#"{"name":"progress.note","args":{}}"#),
        )
        .await;
        assert_eq!(status, 403);

        // A call the machine can serve comes back as the envelope a script
        // catches, not as a bare value.
        let (status, body) = call(
            port,
            "POST",
            "/browser/runtime/run1/call",
            Some(&token),
            Some(r#"{"name":"progress.note","args":{"text":"reading"}}"#),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true, "the route succeeded");
        // The script's envelope travels inside it: a top-level `{ok:false}` is
        // the channel's own "request refused", which is a different thing.
        assert_eq!(body["answer"]["ok"], true);
        assert_eq!(body["answer"]["value"]["called"], "progress.note");
        assert_eq!(body["answer"]["value"]["args"]["text"], "reading");

        // A refusal is data for the script, so it is a 200 as well: the page
        // hands the script the reason and the script decides.
        let (status, body) = call(
            port,
            "POST",
            "/browser/runtime/run1/call",
            Some(&token),
            Some(r#"{"name":"fs.read","args":{"path":"a.txt"}}"#),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true, "a refusal is an answer, not a failed route");
        assert_eq!(body["answer"]["ok"], false);
        assert_eq!(body["answer"]["error"]["kind"], "denied");
        assert!(body["answer"]["error"]["message"]
            .as_str()
            .unwrap_or_default()
            .contains("no project folder"));

        // And a call that names nothing is a bug in the page, not a tool call.
        let (status, _) = call(
            port,
            "POST",
            "/browser/runtime/run1/call",
            Some(&token),
            Some(r#"{"args":{}}"#),
        )
        .await;
        assert_eq!(status, 400);
    }

    #[tokio::test]
    async fn the_dock_asks_whether_the_advanced_view_is_on() {
        let (port, token) = serve(Fake::new());
        // The account's answer, and the same gate as the rest: it is account
        // state behind the token, not something `/health` says.
        let (status, _) = get(port, "/settings", None).await;
        assert_eq!(status, 403);
        let (status, body) = get(port, "/settings", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["advancedMode"], true);
    }

    #[tokio::test]
    async fn the_dock_lists_the_models_and_saves_the_one_it_picks() {
        let fake = Fake::new();
        let (port, token) = serve(fake.clone());

        // The list is the host's, behind the same token as every other route.
        let (status, _) = get(port, "/models", None).await;
        assert_eq!(status, 403);
        let (status, body) = get(port, "/models", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["models"]["providers"][0]["id"], "groq");
        assert_eq!(body["models"]["model"], Value::Null);

        // A pick on an open conversation, and the product's own choice for the
        // next one: two routes, one write each.
        let (status, body) = call(
            port,
            "POST",
            "/chats/c1/model",
            Some(&token),
            Some(r#"{"model":"groq/llama"}"#),
        )
        .await;
        assert_eq!(status, 200, "{body}");
        assert_eq!(
            *fake.chosen_model.lock().unwrap(),
            Some((Some("c1".into()), Some("groq/llama".into())))
        );

        let (status, _) = call(
            port,
            "POST",
            "/model",
            Some(&token),
            Some(r#"{"model":null}"#),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            *fake.chosen_model.lock().unwrap(),
            Some((None, None)),
            "null is the default, not a model called null"
        );

        // A refusal is a 400 with the host's sentence, which the dock shows.
        let (status, body) = call(
            port,
            "POST",
            "/chats/c1/model",
            Some(&token),
            Some(r#"{"model":"nolama"}"#),
        )
        .await;
        assert_eq!(status, 400);
        assert_eq!(body["error"], "A model is named `provider/model`.");
    }

    /// The page learns whether a Stop really stopped something: true when an
    /// engine was told to stop, false with the machine's name when the stop
    /// was handed to another one, and the host's sentence when it could not be
    /// delivered. An unknown chat is still answered (never a 404 here).
    #[tokio::test]
    async fn stop_answers_whether_a_turn_was_really_stopped() {
        let fake = Fake::new();
        let (port, token) = serve(fake.clone());

        let (status, body) = call(port, "POST", "/chats/c1/stop", Some(&token), Some("{}")).await;
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
        assert_eq!(body["stopped"], true);
        assert!(body.get("owner").is_none(), "{body}");

        // Nothing was running anywhere: answered, and honest about it.
        *fake.stop_answer.lock().unwrap() = Ok((false, None));
        let (status, body) = call(port, "POST", "/chats/c1/stop", Some(&token), Some("{}")).await;
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
        assert_eq!(body["stopped"], false);
        assert!(body.get("owner").is_none(), "{body}");
        // A chat id this backend does not know is still an answer, not a 404.
        let (status, body) = call(port, "POST", "/chats/nope/stop", Some(&token), Some("{}")).await;
        assert_eq!(status, 200);
        assert_eq!(body["stopped"], false);

        // The turn ran in another process of this computer, or another
        // machine: its name travels with the answer so the page can say so.
        *fake.stop_answer.lock().unwrap() = Ok((false, Some("Ben's PC".into())));
        let (status, body) = call(port, "POST", "/chats/c1/stop", Some(&token), Some("{}")).await;
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
        assert_eq!(body["stopped"], false);
        assert_eq!(body["owner"], "Ben's PC");

        // The stop could not be delivered: the host's sentence is the error.
        *fake.stop_answer.lock().unwrap() =
            Err("The machine running this conversation is not connected.".into());
        let (status, body) = call(port, "POST", "/chats/c1/stop", Some(&token), Some("{}")).await;
        assert_eq!(status, 400);
        assert_eq!(body["ok"], false);
        assert_eq!(
            body["error"],
            "The machine running this conversation is not connected."
        );
    }

    #[tokio::test]
    async fn chats_and_one_chat_read_back() {
        let (port, token) = serve(Fake::new());
        let (status, body) = get(port, "/chats", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["chats"][0]["id"], "c1");

        let (status, body) = get(port, "/chats/c1", Some(&token)).await;
        assert_eq!(status, 200);
        assert_eq!(body["view"]["messages"][0]["content"], "hello");

        let (status, _) = get(port, "/chats/missing", Some(&token)).await;
        assert_eq!(status, 404);
    }

    #[tokio::test]
    async fn send_accepts_a_message_and_refuses_an_empty_one() {
        let (port, token) = serve(Fake::new());
        let (status, body) = call(
            port,
            "POST",
            "/chats/c1/send",
            Some(&token),
            Some(r#"{"text":"hi","context":"Browser: Hook"}"#),
        )
        .await;
        assert_eq!(status, 202);
        assert_eq!(body["chatId"], "c1");

        let (status, _) = call(
            port,
            "POST",
            "/chats/c1/send",
            Some(&token),
            Some(r#"{"text":"   "}"#),
        )
        .await;
        assert_eq!(status, 400);
    }

    #[tokio::test]
    async fn a_conversation_can_be_created_for_the_first_message() {
        let (port, token) = serve(Fake::new());
        let (status, body) = call(port, "POST", "/chats", Some(&token), Some("{}")).await;
        assert_eq!(status, 202);
        assert_eq!(body["chatId"], "c2");
    }

    /// A reply that used a tool, with the thinking that led to it: what advanced
    /// mode needs and what the simple view ignores.
    #[test]
    fn a_message_carries_what_the_advanced_view_draws() {
        let message = crate::store::Message {
            id: "m1".into(),
            role: "assistant".into(),
            content: "Here it is.".into(),
            origin: None,
            reasoning: Some("the file is in src".into()),
            reasoning_field: None,
            created_at: 1,
            status: "complete".into(),
            error: None,
            usage: None,
            tool_calls: Some(vec![crate::store::ToolCallRecord {
                id: "call-1".into(),
                name: "read_file".into(),
                arguments: r#"{"path":"src/lib.rs"}"#.into(),
            }]),
            tool_call_id: None,
            hidden: false,
            kind: None,
            attachments: Vec::new(),
            paths: Vec::new(),
            compaction: None,
            question: None,
        };
        let json = message_json(&message);
        assert_eq!(json["reasoning"], "the file is in src");
        assert_eq!(json["toolCalls"][0]["name"], "read_file");
        assert_eq!(json["toolCalls"][0]["arguments"], r#"{"path":"src/lib.rs"}"#);
    }

    #[test]
    fn the_descriptor_is_written_beside_the_account_file() {
        let base = std::env::temp_dir().join(format!("hook-channel-{}", std::process::id()));
        // The shared folder, which `lib::shared_dir()` names in a real install and
        // which the account file sits in. Not a sibling of the product folder.
        let shared = base.join("app.hook");
        std::fs::create_dir_all(&shared).expect("dir");
        let backend = Fake::new();
        let path = descriptor_path(Some(shared.as_path()), "chat").expect("path");
        write_descriptor(&path, 4242, "abc", backend.as_ref()).expect("write");
        let raw = std::fs::read_to_string(&path).expect("read");
        let parsed: Value = serde_json::from_str(&raw).expect("json");
        assert_eq!(parsed["port"], 4242);
        assert_eq!(parsed["token"], "abc");
        assert_eq!(parsed["product"], "chat");
        // Named after the product that published it: the folder is shared, and a
        // Hook app in the tray must not overwrite the browser's own host.
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
        assert_eq!(name, "browser-channel.chat.json");
        let _ = std::fs::remove_dir_all(base);
    }

    // The singleton a second host reads before it binds anything
    // (docs/browser-host.md, "One host per machine"): a descriptor whose port
    // still answers /health is a host that is already serving, and the second
    // one must exit without overwriting it. A descriptor left by a killed host
    // reads as nobody home, which is what lets the browser launch a fresh one.
    // Multi-threaded on purpose: the probe reads /health with a blocking socket,
    // and the fake host's task needs another worker to answer on.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_live_sibling_holds_the_descriptor_and_a_dead_port_does_not() {
        let base = std::env::temp_dir().join(format!("hook-channel-sibling-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let shared = base.join("app.hook");
        std::fs::create_dir_all(&shared).expect("dir");
        let write = |product: &str, port: u16, pid: u32| {
            let path = descriptor_path(Some(shared.as_path()), product).expect("path");
            let body = json!({
                "port": port,
                "token": "t",
                "pid": pid,
                "product": product,
                "version": "test",
            });
            std::fs::write(&path, body.to_string()).expect("write");
        };

        // Nothing published, and a phone's shared folder does not exist: there
        // is no sibling to defer to.
        assert!(live_sibling(Some(shared.as_path()), "browser").is_none());
        assert!(live_sibling(None, "browser").is_none());

        // A descriptor outlives the host that wrote it. A port nobody listens
        // on is not a live host, and must not stop this one from starting.
        let closed = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let dead_port = closed.local_addr().expect("addr").port();
        drop(closed);
        write("browser", dead_port, 1234);
        assert!(live_sibling(Some(shared.as_path()), "browser").is_none());

        // A host that answers /health on the port its descriptor names is the
        // one this process must leave alone.
        let (port, _token) = serve(Fake::new());
        // The fake is the chat product. A browser descriptor pointing at the
        // chat app's port is not a browser host.
        write("browser", port, 1234);
        assert!(live_sibling(Some(shared.as_path()), "browser").is_none());
        write("chat", port, 1234);
        let live = live_sibling(Some(shared.as_path()), "chat").expect("a live sibling");
        assert_eq!(live.pid, 1234);
        assert_eq!(live.port, port);
        // And the other product's file is not consulted for the browser.
        assert!(live_sibling(Some(shared.as_path()), "browser").is_none());

        let _ = std::fs::remove_dir_all(base);
    }
}
