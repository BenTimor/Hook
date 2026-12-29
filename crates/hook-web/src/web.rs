//! The wasm surface: what a page calls.
//!
//! Everything here is a thin adapter. The rules live in `session.rs`, `host.rs`
//! and `model.rs`, which are plain Rust and tested without a browser; this file
//! only moves values across the wasm boundary and starts the Worker the sandbox
//! runs in.
//!
//! **The contract with the page** is one object, passed to [`HookWeb::boot`]:
//!
//! ```js
//! {
//!   machine: "Hook Web",             // the name a tool result carries
//!   base: "https://hookcode.io",     // the service root
//!   token: "…" | null,               // the session, when signed in
//!   account: { name, email, subject, plan } | null, // who is signed in
//!   relayView() -> json string,      // the relay's machines, as the page last heard
//!   relayRpc(to, method, paramsJson, waitMs) -> Promise<json string>, // one relay RPC
//!   byokProxy: "https://byok.hookcode.io", // where a personal endpoint is relayed
//!   appVersion: "0.1.0",             // this page's version (X-Hook-App-Version)
//!   workerUrl: "/sandbox-worker.js", // @hook/sandbox's worker entry
//!   http(method, path, bodyJson) -> Promise<{ status, body }>, // one account call
//!   load(key) -> Promise<json|null>,
//!   save(key, json) -> Promise<void>,
//!   note(text) -> void,              // the turn's status line
//!   event(json) -> void              // one event, as it happens: a stream
//!                                    // delta, the rows of a chat that changed,
//!                                    // a turn started or finished
//! }
//!
//! `http` answers with the status and the parsed body rather than throwing on a
//! non-2xx: a few answers are the account saying "this conversation is gone"
//! (404) or "its order moved" (409), which the row sync tells apart from a
//! failure. A transport failure rejects, and that is an error.
//! ```
//!
//! Storage and the account call are the page's because that is where IndexedDB
//! and the session cookie live. **Fetching the model is not**: it is `web-sys`
//! here, so the request the model reads is built and streamed by Rust.

use std::cell::RefCell;
use std::sync::Arc;

use js_sys::{Function, Promise, Reflect};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{future_to_promise, JsFuture};
use wasm_bindgen::JsCast;
use web_sys::{ReadableStreamDefaultReader, Worker};

use hook_code::{CodeRuntime, HostImage};
use hook_engine::events::{EngineEvent, EventSink};
use hook_engine::model::Usage;

use crate::host::{Backend, HttpCall};
use crate::model::{ByteStream, HttpRequest, Transport};
use crate::session::WebSession;
use crate::store::Endpoint;

/// One page, one boot.
struct Page {
    machine: String,
    base: String,
    token: Option<String>,
    http: Function,
    load: Function,
    save: Function,
    note: Function,
    event: Function,
    /// The relay, when the page wired one. A page with no relay is a tab that
    /// is signed out: it lists only itself.
    relay_view: Option<Function>,
    relay_rpc: Option<Function>,
    /// Makes a fresh sandbox Worker. The page owns this because only it can
    /// write the `new Worker(new URL(…), { type: "module" })` Vite can see and
    /// bundle; a URL string would be invisible to the build.
    worker: Option<Function>,
    worker_url: String,
}

thread_local! {
    /// The booted page, so `Backend` and `Transport` can be plain structs.
    static PAGE: RefCell<Option<Page>> = const { RefCell::new(None) };
    /// Pictures a host call opened, drained after each execution.
    static IMAGES: RefCell<Vec<HostImage>> = const { RefCell::new(Vec::new()) };
}

fn page() -> Result<(), String> {
    PAGE.with(|slot| {
        if slot.borrow().is_some() {
            Ok(())
        } else {
            Err("Hook Web has not booted yet.".into())
        }
    })
}

fn with_page<T>(f: impl FnOnce(&Page) -> T) -> Result<T, String> {
    PAGE.with(|slot| {
        slot.borrow()
            .as_ref()
            .map(f)
            .ok_or_else(|| "Hook Web has not booted yet.".to_string())
    })
}

fn js_error(value: JsValue) -> String {
    value
        .as_string()
        .or_else(|| {
            Reflect::get(&value, &JsValue::from_str("message"))
                .ok()
                .and_then(|message| message.as_string())
        })
        .unwrap_or_else(|| "the page reported an error".into())
}

fn parsed(value: JsValue) -> Result<Option<serde_json::Value>, String> {
    if value.is_null() || value.is_undefined() {
        return Ok(None);
    }
    let text = value.as_string().unwrap_or_else(|| {
        js_sys::JSON::stringify(&value)
            .map(|text| text.as_string().unwrap_or_default())
            .unwrap_or_default()
    });
    if text.trim().is_empty() || text == "null" {
        return Ok(None);
    }
    serde_json::from_str(&text).map(Some).map_err(|error| error.to_string())
}

async fn call(promise: Result<JsValue, JsValue>) -> Result<JsValue, String> {
    let promise = promise.map_err(js_error)?;
    let promise: Promise = promise.dyn_into().map_err(|_| "the page did not return a promise")?;
    JsFuture::from(promise).await.map_err(js_error)
}

/// The account and the tab's storage, as the page implements them.
struct PageBackend;

#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl Backend for PageBackend {
    async fn http(&self, request: HttpCall) -> Result<serde_json::Value, String> {
        let (status, body) = self.http_status(request).await?;
        if (200..300).contains(&status) {
            Ok(body)
        } else {
            Err(crate::rows::http_error(status, &body))
        }
    }

    async fn http_status(&self, request: HttpCall) -> Result<(u16, serde_json::Value), String> {
        let body = request
            .body
            .map(|body| body.to_string())
            .unwrap_or_else(|| "null".into());
        let answer = with_page(|page| {
            page.http.call3(
                &JsValue::NULL,
                &JsValue::from_str(request.method),
                &JsValue::from_str(&request.path),
                &JsValue::from_str(&body),
            )
        })?
        .map_err(js_error)?;
        // The page's function is async: what comes back is a promise, not the
        // answer. Awaiting it here is what makes a stored document visible to
        // Rust at all — without it every `load` read an empty object.
        let answer = call(Ok(answer)).await?;
        let value = parsed(answer)?.unwrap_or(serde_json::Value::Null);
        // The page answers `{ status, body }`. A bare object is a 200, which is
        // what an older page returned.
        let envelope = value.as_object().filter(|object| {
            object.get("status").map(|status| status.is_number()).unwrap_or(false)
                && object.contains_key("body")
        });
        match envelope {
            Some(object) => {
                let code = object
                    .get("status")
                    .and_then(serde_json::Value::as_u64)
                    .unwrap_or(200) as u16;
                let body = object.get("body").cloned().unwrap_or(serde_json::Value::Null);
                Ok((code, body))
            }
            None => Ok((200, value)),
        }
    }

    async fn load(&self, key: &str) -> Result<Option<serde_json::Value>, String> {
        let promise = with_page(|page| page.load.call1(&JsValue::NULL, &JsValue::from_str(key)))?
            .map_err(js_error)?;
        let answer = call(Ok(promise)).await?;
        parsed(answer)
    }

    async fn save(&self, key: &str, value: &serde_json::Value) -> Result<(), String> {
        let promise = with_page(|page| {
            page.save.call2(
                &JsValue::NULL,
                &JsValue::from_str(key),
                &JsValue::from_str(&value.to_string()),
            )
        })?
        .map_err(js_error)?;
        if promise.is_undefined() || promise.is_null() {
            return Ok(());
        }
        call(Ok(promise)).await.map(|_| ())
    }

    fn token(&self) -> Option<String> {
        with_page(|page| page.token.clone()).ok().flatten()
    }

    fn note(&self, text: &str) {
        let _ = with_page(|page| {
            page.note.call1(&JsValue::NULL, &JsValue::from_str(text))
        });
    }

    fn title(&self, chat_id: &str, title: &str) {
        let payload = serde_json::json!({
            "kind": "title",
            "chatId": chat_id,
            "title": title,
        })
        .to_string();
        let _ = with_page(|page| {
            page.event
                .call1(&JsValue::NULL, &JsValue::from_str(&payload))
        });
    }

    fn chat(&self, row: &serde_json::Value) {
        let payload = serde_json::json!({ "kind": "chat", "chat": row }).to_string();
        let _ = with_page(|page| {
            page.event
                .call1(&JsValue::NULL, &JsValue::from_str(&payload))
        });
    }

    fn emit(&self, event: &serde_json::Value) {
        let payload = event.to_string();
        let _ = with_page(|page| {
            page.event
                .call1(&JsValue::NULL, &JsValue::from_str(&payload))
        });
    }

    fn take_images(&self) -> Vec<HostImage> {
        IMAGES.with(|images| std::mem::take(&mut *images.borrow_mut()))
    }

    async fn relay_view(&self) -> Result<serde_json::Value, String> {
        let Some(function) = with_page(|page| page.relay_view.clone()).ok().flatten() else {
            return Ok(serde_json::json!({
                "state": "signedOut",
                "message": null,
                "selfId": "",
                "selfName": "",
                "devices": [],
            }));
        };
        let answer = function.call0(&JsValue::NULL).map_err(js_error)?;
        // The page answers with the JSON text of the view, synchronously: it is
        // what the socket last said, not a request.
        let parsed = parsed(answer)?.unwrap_or(serde_json::Value::Null);
        Ok(parsed)
    }

    async fn relay_rpc(
        &self,
        to: &str,
        method: &str,
        params: serde_json::Value,
        wait_ms: u64,
    ) -> Result<serde_json::Value, String> {
        let Some(function) = with_page(|page| page.relay_rpc.clone()).ok().flatten() else {
            return Err("This tab is not connected to Hook right now.".into());
        };
        let promise = function
            .call4(
                &JsValue::NULL,
                &JsValue::from_str(to),
                &JsValue::from_str(method),
                &JsValue::from_str(&params.to_string()),
                &JsValue::from_f64(wait_ms as f64),
            )
            .map_err(js_error)?;
        let answer = call(Ok(promise)).await?;
        Ok(parsed(answer)?.unwrap_or(serde_json::Value::Null))
    }
}

/// `fetch`, reading the body as it arrives.
///
/// It lives here rather than in the page's JavaScript so the request the model
/// reads is built and streamed by Rust: the page supplies a session, not an
/// opinion about the wire.
struct FetchTransport;

#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl Transport for FetchTransport {
    async fn post(&self, request: HttpRequest) -> Result<ByteStream, String> {
        let window = web_sys::window().ok_or_else(|| "there is no window".to_string())?;
        let headers = web_sys::Headers::new().map_err(js_error)?;
        for (name, value) in &request.headers {
            headers.append(name, value).map_err(js_error)?;
        }
        let init = web_sys::RequestInit::new();
        init.set_method("POST");
        init.set_headers(&headers);
        init.set_body(&JsValue::from_str(&request.body));

        let built = web_sys::Request::new_with_str_and_init(&request.url, &init).map_err(js_error)?;
        let response = JsFuture::from(window.fetch_with_request(&built))
            .await
            .map_err(js_error)?;
        let response: web_sys::Response = response
            .dyn_into()
            .map_err(|_| "fetch did not return a response".to_string())?;
        if !response.ok() {
            let status = response.status();
            // The provider explains itself in the body, and that sentence is
            // what a person needs to see rather than "HTTP 400".
            let text = JsFuture::from(response.text().map_err(js_error)?)
                .await
                .ok()
                .and_then(|text| text.as_string())
                .unwrap_or_default();
            let detail = serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .and_then(|value| {
                    value
                        .pointer("/error/message")
                        .or_else(|| value.get("message"))
                        .and_then(|message| message.as_str())
                        .map(str::to_string)
                })
                .unwrap_or_else(|| text.chars().take(300).collect());
            return Err(if detail.trim().is_empty() {
                format!("The endpoint answered {status}.")
            } else {
                format!("The endpoint answered {status}: {detail}")
            });
        }

        let body = response
            .body()
            .ok_or_else(|| "the endpoint sent no body".to_string())?;
        let reader: ReadableStreamDefaultReader = body
            .get_reader()
            .dyn_into()
            .map_err(|_| "the body cannot be read".to_string())?;
        Ok(Box::pin(futures_util::stream::unfold(
            Some(reader),
            |reader| async move {
                let reader = reader?;
                let read = reader.read();
                let chunk = match JsFuture::from(read).await {
                    Ok(chunk) => chunk,
                    Err(error) => return Some((Err(js_error(error)), None)),
                };
                let done = Reflect::get(&chunk, &JsValue::from_str("done"))
                    .ok()
                    .and_then(|done| done.as_bool())
                    .unwrap_or(true);
                if done {
                    return None;
                }
                let value = Reflect::get(&chunk, &JsValue::from_str("value"))
                    .ok()
                    .and_then(|value| value.dyn_into::<js_sys::Uint8Array>().ok());
                match value {
                    Some(bytes) => Some((Ok(bytes.to_vec()), Some(reader))),
                    None => None,
                }
            },
        )))
    }
}

/// Forwards the turn to the page, one event at a time.
struct PageEvents;

impl EventSink for PageEvents {
    fn event(&self, event: EngineEvent) {
        let json = match event_json(&event) {
            Some(json) => json,
            None => return,
        };
        let _ = with_page(|page| page.event.call1(&JsValue::NULL, &JsValue::from_str(&json)));
    }
}

/// The same names the desktop's stream uses, so one renderer draws both.
fn event_json(event: &EngineEvent) -> Option<String> {
    let value = match event {
        EngineEvent::TextDelta(text) => serde_json::json!({ "kind": "text", "text": text }),
        EngineEvent::ReasoningDelta(text) => {
            serde_json::json!({ "kind": "reasoning", "text": text })
        }
        EngineEvent::ToolStarted {
            id,
            name,
            arguments,
            machine,
            title,
        } => serde_json::json!({
            "kind": "tool_started",
            "id": id,
            "name": name,
            "machine": machine,
            "title": title,
            "arguments": arguments,
        }),
        EngineEvent::ToolFinished {
            id,
            output,
            ok,
            duration_ms,
            error,
        } => serde_json::json!({
            "kind": "tool_finished",
            "id": id,
            "output": output,
            "ok": ok,
            "duration_ms": duration_ms,
            "error": error,
        }),
        EngineEvent::Usage(Usage {
            input_tokens,
            output_tokens,
            cached_input_tokens,
        }) => serde_json::json!({
            "kind": "usage",
            "input": input_tokens,
            "output": output_tokens,
            "cached": cached_input_tokens,
        }),
        // A checkpoint of the rounds so far is the host's business, not the
        // page's: the tab has nothing it could do with it.
        EngineEvent::Round { .. } => return None,
    };
    Some(value.to_string())
}

/// Builds the session. `config` is the object described in this module's
/// documentation; the returned promise resolves to the chat list, which is what
/// a first paint needs.
#[wasm_bindgen]
pub fn boot(config: JsValue) -> Promise {
        future_to_promise(async move {
            let field = |name: &str| Reflect::get(&config, &JsValue::from_str(name));
            let function = |name: &str| -> Result<Function, String> {
                field(name)
                    .map_err(js_error)?
                    .dyn_into::<Function>()
                    .map_err(|_| format!("`{name}` must be a function"))
            };
            let text = |name: &str| -> Option<String> {
                field(name).ok().and_then(|value| value.as_string())
            };

            let page = Page {
                machine: text("machine").unwrap_or_else(|| "Hook Web".into()),
                base: text("base").unwrap_or_else(|| "https://hookcode.io".into()),
                token: text("token").filter(|token| !token.trim().is_empty()),
                http: function("http")?,
                load: function("load")?,
                save: function("save")?,
                note: function("note").unwrap_or_else(|_| Function::new_no_args("")),
                event: function("event").unwrap_or_else(|_| Function::new_no_args("")),
                relay_view: function("relayView").ok(),
                relay_rpc: function("relayRpc").ok(),
                worker: function("worker").ok(),
                worker_url: text("workerUrl").unwrap_or_else(|| "/sandbox-worker.js".into()),
            };
            // Who is signed in, as the page's account call reported them. A tab
            // with no account gets no identity frame.
            let account = {
                let value = field("account").ok().unwrap_or(JsValue::NULL);
                let take = |key: &str| -> Option<String> {
                    Reflect::get(&value, &JsValue::from_str(key))
                        .ok()
                        .and_then(|field| field.as_string())
                        .map(|field| field.trim().to_string())
                        .filter(|field| !field.is_empty())
                };
                let name = take("name");
                let email = take("email");
                let subject = take("subject").unwrap_or_default();
                let plan = take("plan");
                if name.is_none() && email.is_none() && subject.is_empty() {
                    None
                } else {
                    Some(crate::session::Account {
                        name,
                        email,
                        subject,
                        plan,
                    })
                }
            };
            let machine = page.machine.clone();
            let base = page.base.clone();
            let token = page.token.clone();
            let byok_proxy = text("byokProxy").filter(|value| !value.trim().is_empty());
            let version = text("appVersion").unwrap_or_default();
            PAGE.with(|slot| *slot.borrow_mut() = Some(page));

            // The closure captures nothing: it reads the booted page, so it is
            // `Send + Sync` on every target and the same runtime serves both.
            let runtime: Arc<dyn CodeRuntime> = Arc::new(hook_code::WorkerRuntime::new(|| {
                let (factory, url) = with_page(|page| (page.worker.clone(), page.worker_url.clone()))?;
                match factory {
                    Some(factory) => factory
                        .call0(&JsValue::NULL)
                        .map_err(js_error)?
                        .dyn_into::<Worker>()
                        .map_err(|_| "the worker factory did not return a Worker".to_string()),
                    None => Worker::new(&url).map_err(js_error),
                }
            }));

            let models = Arc::new(crate::HttpModels {
                transport: Arc::new(FetchTransport),
                base,
                token,
                byok_proxy,
                version,
            });
            let session = Arc::new(
                WebSession::new(Arc::new(PageBackend), runtime, models, machine)
                    .with_account(account),
            );
            let chat_id = session
                .chat_list()
                .await
                .map_err(|error| JsValue::from_str(&error))?;
            SESSIONS.with(|slot| {
                slot.borrow_mut().replace(session);
            });
        Ok(JsValue::from_str(&chat_id.to_string()))
    })
}

// The booted session. A page boots once, so this is a singleton rather than a
// handle the app has to thread through every call.
thread_local! {
    static SESSIONS: RefCell<Option<Arc<WebSession>>> = const { RefCell::new(None) };
}

fn session() -> Result<Arc<WebSession>, String> {
    SESSIONS.with(|slot| {
        slot.borrow()
            .clone()
            .ok_or_else(|| "Hook Web has not booted yet.".to_string())
    })
}

fn promise_of<T: serde::Serialize + 'static>(work: impl std::future::Future<Output = Result<T, String>> + 'static) -> Promise {
    future_to_promise(async move {
        let value = work.await.map_err(|error| JsValue::from_str(&error))?;
        serde_json::to_string(&value)
            .map(|text| JsValue::from_str(&text))
            .map_err(|error| JsValue::from_str(&error.to_string()))
    })
}

/// Runs one turn. Resolves to a summary; the deltas arrive through `event`,
/// and the rows the turn stores arrive as `rows` events.
///
/// `messageId` is the id the page gave its optimistic message row (a client
/// uuid): the stored row carries the same id, so the message on screen IS the
/// stored one.
#[wasm_bindgen]
pub fn send(chat_id: Option<String>, text: String, message_id: Option<String>) -> Promise {
    future_to_promise(async move {
        let session = session().map_err(|error| JsValue::from_str(&error))?;
        let summary = session
            .send_message(chat_id.as_deref(), &text, message_id.as_deref(), &PageEvents)
            .await
            .map_err(|error| JsValue::from_str(&error))?;
        let value = serde_json::json!({
            "chat_id": summary.chat_id,
            "stop": summary.stop,
            "messages": summary.messages,
            "error": summary.error,
            "usage": {
                "input": summary.usage.input_tokens,
                "output": summary.usage.output_tokens,
                "cached": summary.usage.cached_input_tokens,
            },
        });
        Ok(JsValue::from_str(&value.to_string()))
    })
}

/// Runs the continue of an interrupted reply in this tab: the last finished
/// round is in storage already, so this adds the hidden frame telling the model
/// where it stopped and starts the turn again.
#[wasm_bindgen(js_name = continueTurn)]
pub fn continue_turn(chat_id: String) -> Promise {
    future_to_promise(async move {
        let session = session().map_err(|error| JsValue::from_str(&error))?;
        let summary = session
            .continue_turn(&chat_id, &PageEvents)
            .await
            .map_err(|error| JsValue::from_str(&error))?;
        let value = serde_json::json!({
            "chat_id": summary.chat_id,
            "stop": summary.stop,
            "messages": summary.messages,
            "error": summary.error,
            "usage": {
                "input": summary.usage.input_tokens,
                "output": summary.usage.output_tokens,
                "cached": summary.usage.cached_input_tokens,
            },
        });
        Ok(JsValue::from_str(&value.to_string()))
    })
}

/// Stops the running turn. Safe to call when nothing is running.
#[wasm_bindgen]
pub fn stop() {
    if let Ok(session) = session() {
        session.stop();
    }
}

/// How many tokens the next request for this conversation would carry, for the
/// context meter under the thread. A window it is measured against belongs to
/// the page's model card; zero means the conversation is unknown.
#[wasm_bindgen(js_name = contextUsed)]
pub fn context_used(chat_id: String) -> Promise {
    promise_of(async move {
        let session = session()?;
        let used = session.context_used(&chat_id).await?;
        Ok(serde_json::json!({ "usedTokens": used }))
    })
}

/// The chat list, newest first.
#[wasm_bindgen(js_name = chatList)]
pub fn chat_list() -> Promise {
    promise_of(async move {
        let session = session()?;
        session.chat_list().await
    })
}

/// One conversation, as the thread draws it.
#[wasm_bindgen]
pub fn history(chat_id: String) -> Promise {
    promise_of(async move {
        let session = session()?;
        session.history(&chat_id).await
    })
}

/// Opens one conversation the way the desktop's open_chat does: its meta and
/// the newest page of rows (30) this device holds, answered at once and
/// without a request. `ordered: false` means only the meta is here yet — the
/// rows arrive as a `rows` event. The chat becomes the one the tab follows,
/// and its refresh runs in the background so the page never waits for the
/// network.
#[wasm_bindgen(js_name = openChat)]
pub fn open_chat(chat_id: String) -> Promise {
    future_to_promise(async move {
        let session = session().map_err(|error| JsValue::from_str(&error))?;
        let view = session
            .open_chat(&chat_id)
            .await
            .map_err(|error| JsValue::from_str(&error))?;
        // After the local view is on its way: the delta (or the tail window,
        // for a chat this device never held) reaches the page as a rows event.
        let waking = session.clone();
        wasm_bindgen_futures::spawn_local(async move {
            let _ = waking.refresh_open().await;
        });
        serde_json::to_string(&view)
            .map(|text| JsValue::from_str(&text))
            .map_err(|error| JsValue::from_str(&error.to_string()))
    })
}

/// A page of older history directly before `beforeId`, in order, and whether
/// older history sits above it (`{ messages, hasMoreBefore }`). Answered from
/// this device when it holds the whole page, otherwise from the account's
/// history endpoint and kept here. An error string (`stale_window`, offline)
/// clears the page's loading flag and allows a retry.
#[wasm_bindgen(js_name = chatBefore)]
pub fn chat_before(chat_id: String, before_id: String, limit: Option<u32>) -> Promise {
    promise_of(async move {
        let session = session()?;
        session.chat_before(&chat_id, &before_id, limit).await
    })
}

/// Which conversation the tab is looking at (`null` on the new-chat screen):
/// only its rows are followed by a sync cycle.
#[wasm_bindgen(js_name = setOpenChat)]
pub fn set_open_chat(chat_id: Option<String>) {
    if let Ok(session) = session() {
        session.set_open(chat_id.as_deref());
    }
}

#[wasm_bindgen(js_name = deleteChat)]
pub fn delete_chat(chat_id: String) -> Promise {
    promise_of(async move {
        let session = session()?;
        session.delete_chat(&chat_id).await.map(|_| ())
    })
}

#[wasm_bindgen(js_name = setChatModel)]
pub fn set_chat_model(chat_id: String, model: Option<String>) -> Promise {
    promise_of(async move {
        let session = session()?;
        session
            .set_model(&chat_id, model.as_deref())
            .await
            .map(|_| ())
    })
}

/// Pin or unpin a conversation. Pinned is account data, so it syncs.
#[wasm_bindgen(js_name = setPinned)]
pub fn set_pinned(chat_id: String, pinned: bool) -> Promise {
    promise_of(async move {
        let session = session()?;
        session.set_pinned(&chat_id, pinned).await.map(|_| ())
    })
}

/// One sync cycle: push what this tab changed, take what the account has.
///
/// Signed out it resolves to a report with nothing in it — a tab that never
/// signs in is not a tab that is failing to sync.
#[wasm_bindgen(js_name = syncNow)]
pub fn sync_now() -> Promise {
    future_to_promise(async move {
        let session = session().map_err(|error| JsValue::from_str(&error))?;
        let report = session.sync().await.map_err(|error| JsValue::from_str(&error))?;
        let value = serde_json::json!({
            "pulled": report.pulled,
            "pushed": report.pushed,
            "deleted": report.deleted,
            "cursor": report.cursor,
            "changed": report.changed(),
        });
        Ok(JsValue::from_str(&value.to_string()))
    })
}

/// Hook's catalogue: the models this account can ask for, and what they cost.
///
/// A tab serves no model without an account, so signed out this is `null` and
/// the page says so in one sentence rather than showing an empty list.
#[wasm_bindgen]
pub fn catalogue() -> Promise {
    future_to_promise(async move {
        let session = session().map_err(|error| JsValue::from_str(&error))?;
        if !session.signed_in() {
            return Ok(JsValue::from_str("null"));
        }
        let answer = session
            .catalogue()
            .await
            .map_err(|error| JsValue::from_str(&error))?;
        Ok(JsValue::from_str(&answer.to_string()))
    })
}

#[wasm_bindgen]
pub fn settings() -> Promise {
    promise_of(async move {
        let session = session()?;
        session.settings().await
    })
}

#[wasm_bindgen(js_name = saveSettings)]
pub fn save_settings(json: String) -> Promise {
    promise_of(async move {
        let session = session()?;
        let settings: crate::Settings = serde_json::from_str(&json).map_err(|e| e.to_string())?;
        session.save_settings(&settings).await.map(|_| ())
    })
}

/// The endpoint the person typed in, which is the signed-out path to a model.
#[wasm_bindgen(js_name = setEndpoint)]
pub fn set_endpoint(json: String) -> Promise {
    promise_of(async move {
        let session = session()?;
        let mut settings = session.settings().await?;
        let before = settings.endpoint.clone();
        settings.endpoint = if json.trim().is_empty() || json == "null" {
            None
        } else {
            Some(serde_json::from_str::<Endpoint>(&json).map_err(|error| error.to_string())?)
        };
        if let Some(model) = settings
            .endpoint
            .as_ref()
            .and_then(|endpoint| endpoint.models.first().cloned())
        {
            settings.model = Some(model);
        }
        session.save_settings(&settings).await?;
        if session.signed_in() {
            // Keep the account's encrypted copy in step with this browser. A
            // deployment without a provider secret refuses the upload; that must
            // not undo the local save.
            let _ = session.share_endpoint(before.as_ref()).await;
        }
        Ok(())
    })
}

/// The memories, for Settings. The exported name avoids `memory`, which is the
/// wasm module's own linear memory: a second export with that name makes the
/// whole instance uninstantiable ("Duplicate export name 'memory'").
#[wasm_bindgen(js_name = memoryList)]
pub fn memory_list() -> Promise {
    promise_of(async move {
        let session = session()?;
        session.memory_view().await
    })
}

#[wasm_bindgen(js_name = memorySave)]
pub fn memory_save(text: String, pinned: bool) -> Promise {
    promise_of(async move {
        let session = session()?;
        session.memory_save(&text, pinned).await
    })
}

#[wasm_bindgen(js_name = memoryUpdate)]
pub fn memory_update(id: String, text: Option<String>, pinned: Option<bool>) -> Promise {
    promise_of(async move {
        let session = session()?;
        session.memory_update(&id, text.as_deref(), pinned).await
    })
}

#[wasm_bindgen(js_name = memoryDelete)]
pub fn memory_delete(id: String) -> Promise {
    promise_of(async move {
        let session = session()?;
        session.memory_delete(&id).await
    })
}

#[wasm_bindgen(js_name = memoryClear)]
pub fn memory_clear() -> Promise {
    promise_of(async move {
        let session = session()?;
        session.memory_clear().await
    })
}

#[wasm_bindgen(js_name = memorySetEnabled)]
pub fn memory_set_enabled(enabled: bool) -> Promise {
    promise_of(async move {
        let session = session()?;
        session.memory_set_enabled(enabled).await
    })
}

/// What the account can spend on Hook's own models, in USD.
#[wasm_bindgen]
pub fn credits() -> Promise {
    promise_of(async move {
        let session = session()?;
        session.credits().await
    })
}

#[wasm_bindgen(js_name = setDraft)]
pub fn set_draft(chat_id: String, text: String) -> Promise {
    promise_of(async move {
        let session = session()?;
        session.set_draft(&chat_id, &text).await.map(|_| ())
    })
}

#[wasm_bindgen]
pub fn draft(chat_id: String) -> Promise {
    promise_of(async move {
        let session = session()?;
        session.draft(&chat_id).await
    })
}

/// What this tab would send to the account, as a person can read it.
#[wasm_bindgen]
pub fn footprint() -> Promise {
    promise_of(async move {
        let session = session()?;
        session.footprint().await
    })
}

/// Forget everything this tab kept.
#[wasm_bindgen]
pub fn wipe() -> Promise {
    promise_of(async move {
        let session = session()?;
        session.wipe().await.map(|_| ())
    })
}

/// Whether the page is booted, so the app can paint before it asks.
#[wasm_bindgen(js_name = isBooted)]
pub fn is_booted() -> bool {
    page().is_ok()
}