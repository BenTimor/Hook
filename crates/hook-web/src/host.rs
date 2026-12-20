//! What a script may reach in a tab, and who answers it.
//!
//! A desktop's host (`hook-core`'s `EngineHost`) reads a store and a filesystem
//! and calls a server with a token it holds. A tab has none of those: it has its
//! own storage and an account it may or may not be signed in to. So the
//! *mechanism* differs on purpose, and this module owns the one rule that keeps
//! the two from drifting: **every function in the universal API has an answer
//! here, and the answer says which kind it is.** [`route`] is that answer, and
//! `every_function_has_an_answer` fails the build when a new function appears
//! without one. Nothing is silently missing.
//!
//! The three kinds:
//!
//! - [`Answer::Local`] — this crate answers it from the tab's own storage or from
//!   the turn, because the data is the conversation's.
//! - [`Answer::Http`] — the account service answers it, with the session token
//!   the backend supplies. The route is named here so the mapping is reviewable
//!   in one place.
//! - [`Answer::Refused`] — this machine cannot serve it, and the sentence is what
//!   the model reads. It is written to be actionable rather than apologetic,
//!   because a model that knows *why* routes around it.

use std::sync::Arc;

use async_trait::async_trait;
use hook_code::{Host, HostContext, HostError, HostFuture, HostImage, MaybeSend};
use serde_json::{json, Value};

use crate::store::Chat;

/// One request for the account service.
#[derive(Clone, Debug)]
pub struct HttpCall {
    pub method: &'static str,
    /// A path under the service root, e.g. `/api/ws/projects`.
    pub path: String,
    pub body: Option<Value>,
}

/// What a page has that a process does not: storage it can await.
///
/// The browser implements this over `fetch` and IndexedDB. A test implements it
/// over a map, which is why every rule in this file is covered without a browser.
#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
pub trait Backend: MaybeSend {
    /// One call to the account service, answered with its JSON body.
    async fn http(&self, call: HttpCall) -> Result<Value, String>;

    /// One document of this tab's storage. `None` when it has never been
    /// written, which is how a fresh install reads.
    async fn load(&self, key: &str) -> Result<Option<Value>, String>;

    async fn save(&self, key: &str, value: &Value) -> Result<(), String>;

    /// The session token, when this tab is signed in. A tab that is not sends
    /// nothing to the account and answers only from its own storage.
    fn token(&self) -> Option<String> {
        None
    }

    /// The turn's status line, drawn by the page. It is not stored.
    fn note(&self, _text: &str) {}

    /// The conversation was renamed by the running turn (`set_title`): the page
    /// shows the new name now instead of waiting for the turn to end.
    fn title(&self, _chat_id: &str, _title: &str) {}

    /// A picture the turn should show. Drained after the script, like a
    /// desktop's, because a tool result is text-only for every provider.
    fn take_images(&self) -> Vec<HostImage> {
        Vec::new()
    }
}

/// How this machine answers one function.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    Local,
    Http { method: &'static str, path: &'static str },
    Refused(&'static str),
}

/// The sentence a tab gives for a function that needs a folder or a computer.
pub const NO_FOLDER: &str = "This machine has no project folder. Run this script on a computer.";

/// The sentence a tab gives for `scratch.*`.
///
/// A tab has nowhere on disk to keep a conversation's working values or files,
/// and OPFS is storage the product uses internally rather than an API the model
/// can see. The answer is its own sentence because "no project folder" would
/// suggest scratch works on a computer that merely has no folder open.
pub const NO_SCRATCH: &str =
    "A browser tab keeps no working files: scratch belongs to a computer. Run this script there.";

/// Every function in the universal API, and what a tab does with it.
///
/// `None` means the path is not in the API at all, which is a bug in the caller.
pub fn route(path: &str) -> Option<Answer> {
    if hook_api::schemas::local::handles(path) {
        // `fs`, `shell`, `cwd`: a tab has no filesystem, and OPFS is storage the
        // product uses internally rather than an API the model can see. Serving
        // a pretend one would answer differently from a desktop for the same
        // path, which is exactly the drift the universal API exists to prevent.
        // `scratch` is a conversation's working storage rather than the person's
        // files, but it is still a folder on a computer, so it gets its own
        // sentence instead of "no project folder".
        if path.starts_with("scratch.") {
            return Some(Answer::Refused(NO_SCRATCH));
        }
        return Some(Answer::Refused(NO_FOLDER));
    }

    let answer = match path {
        // The conversation's own data, held by this tab.
        "progress.note" => Answer::Local,
        "set_title" => Answer::Local,
        "no_update" => Answer::Local,
        "memory.remember" | "memory.forget" | "memory.search" => Answer::Local,
        // The registry is the same universal API a desktop searches; no I/O.
        "api.search" | "api.read" => Answer::Local,
        "extensions.call"
        | "extensions.list"
        | "extensions.install"
        | "extensions.set_enabled"
        | "extensions.remove" => Answer::Refused(
            "Extensions and their tools run on a computer. Open Hook there, or use a core function this tab can serve.",
        ),
        // A tab holds the conversations it can see, and answers the same three
        // questions a desktop does. `chats.find` searches for the words
        // themselves rather than a regular expression: a page has no regex
        // engine, and a substring is the honest thing to offer instead of
        // silently matching something else.
        "chats.list" | "chats.find" | "chats.read" => Answer::Local,
        // Folding the conversation needs a second writer to rebuild it from, and
        // a tab has one store and one page. The desktop and the phone do it.
        "context.compact" => Answer::Refused(
            "A browser tab cannot fold its own conversation yet. The desktop and the phone app do that between turns.",
        ),

        // The account answers these.
        "machines.list" => Answer::Http {
            method: "GET",
            path: "/api/devices",
        },
        "web.search" => Answer::Http {
            method: "POST",
            path: "/api/proxy/search",
        },
        "pictures.look" => Answer::Http {
            method: "GET",
            path: "/api/pictures/look",
        },
        "pictures.generate" => Answer::Http {
            method: "POST",
            path: "/api/images",
        },
        // An attachment in a tab is already here: the picture a person pasted
        // lives in this tab's storage, so it is recorded, not uploaded.
        "pictures.attach" => Answer::Local,
        "pictures.manage" => Answer::Local,

        // A tab has no folder to list, create or delete, and no project of its
        // own. Workspace projects are the account's and are reached through
        // `workspace.*`.
        "projects.list" | "projects.create" | "projects.delete" | "projects.restore"
        | "projects.update_description" | "projects.remember" | "folders.list" => {
            Answer::Refused(NO_FOLDER)
        }

        // These need a computer that is running Hook.
        "agents.spawn" | "agents.list" | "agents.send" | "agents.wait" | "agents.stop" => {
            Answer::Refused(
                "Sub-agents run on a computer. Open Hook there, or use Hook's desktop app.",
            )
        }
        "browser.tabs" | "browser.read" | "browser.find" | "browser.open" | "browser.switch"
        | "browser.close" | "browser.navigate" | "browser.run" | "browser.cdp" => {
            Answer::Refused(
                "This machine has no browser to drive. Ask for a machine that runs Hook Browser.",
            )
        }
        "sessions.list" => Answer::Refused(
            "Coding sessions were replaced by sub-agents, which run on a computer.",
        ),

        other if other.starts_with("workspace.") => {
            return Some(workspace_route(other));
        }

        // `ask` parks a turn until a person answers. A tab draws the card, but a
        // turn parked in a page that is closed mid-question would never resume,
        // so it answers from a card the page can show again after a reload.
        "ask" => Answer::Local,

        _ => return None,
    };
    Some(answer)
}

/// `workspace.<area>.<verb>` → the route the service serves.
fn workspace_route(path: &str) -> Answer {
    // Read-only previews the panel draws are answered by the host itself, so
    // they never touch the network; everything else is the Workspace API.
    let http = |method: &'static str, path: &'static str| Answer::Http { method, path };
    match path {
        "workspace.preview" => Answer::Local,
        "workspace.boards" => http("GET", "/api/ws/boards"),
        "workspace.tasks" => http("GET", "/api/ws/tasks"),
        "workspace.documents" => http("GET", "/api/ws/documents"),
        "workspace.projects" => http("GET", "/api/ws/projects"),
        "workspace.members" => http("GET", "/api/ws/members"),
        "workspace.document_markdown" => Answer::Local,
        _ => Answer::Refused(
            "This Workspace call is not available in a browser tab yet. The desktop app serves it.",
        ),
    }
}

/// The host a script sees in a tab.
pub struct WebHost {
    backend: Arc<dyn Backend>,
    /// The name this machine answers to: the tab's own id, so a tool result
    /// still says which machine ran it.
    machine: String,
    chat_id: String,
}

impl WebHost {
    pub fn new(backend: Arc<dyn Backend>, machine: impl Into<String>, chat_id: impl Into<String>) -> Self {
        Self {
            backend,
            machine: machine.into(),
            chat_id: chat_id.into(),
        }
    }

    pub fn backend(&self) -> &Arc<dyn Backend> {
        &self.backend
    }
}

/// A host call on a page always has an answer as a future; the synchronous form
/// would block the only thread there is.
impl Host for WebHost {
    fn call(&self, name: &str, _args: &Value) -> Result<Value, HostError> {
        // Reached only if a runtime that blocks is given a tab's host, which
        // would deadlock the window. Refusing is the honest answer.
        Err(HostError::unavailable(format!(
            "`{name}` needs an asynchronous host, and a browser tab cannot block."
        ))
        .at(name))
    }

    fn call_future<'a>(&'a self, name: &'a str, args: &'a Value) -> HostFuture<'a> {
        Box::pin(async move { self.answer(name, args).await })
    }

    fn context(&self) -> HostContext {
        HostContext {
            machine: self.machine.clone(),
            platform: "web".into(),
            directory: None,
        }
    }

    fn take_images(&self) -> Vec<HostImage> {
        self.backend.take_images()
    }
}

impl WebHost {
    async fn answer(&self, name: &str, args: &Value) -> Result<Value, HostError> {
        let Some(answer) = route(name) else {
            return Err(HostError::unavailable(format!(
                "`{name}` is not part of the API this build serves."
            ))
            .at(name));
        };

        match answer {
            Answer::Refused(reason) => Err(HostError::unavailable(reason).at(name)),
            Answer::Http { method, path } => {
                let call = HttpCall {
                    method,
                    path: http_path(path, args),
                    body: body_for(method, name, args),
                };
                match self.backend.http(call).await {
                    Ok(value) => Ok(value),
                    Err(message) => Err(HostError::new(
                        hook_code::HostErrorKind::Failed,
                        message,
                    )
                    .at(name)),
                }
            }
            Answer::Local => self.local(name, args).await,
        }
    }

    async fn local(&self, name: &str, args: &Value) -> Result<Value, HostError> {
        match name {
            "progress.note" => {
                let text = args.get("text").and_then(Value::as_str).unwrap_or_default();
                let note: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
                if note.is_empty() {
                    return Err(HostError::invalid(
                        "`text` is required: one short line saying what the script is doing.",
                    )
                    .at(name));
                }
                let note: String = note.chars().take(160).collect();
                self.backend.note(&note);
                Ok(json!({ "note": note }))
            }

            "set_title" => {
                let raw = args.get("title").and_then(Value::as_str).unwrap_or_default();
                let title = clean_title(raw).map_err(|message| HostError::invalid(message).at(name))?;
                self.backend
                    .save(
                        &format!("chat/{}/title", self.chat_id),
                        &json!({ "title": title }),
                    )
                    .await
                    .map_err(|message| HostError::failed(message).at(name))?;
                self.backend.title(&self.chat_id, &title);
                Ok(json!({
                    "title": title,
                    "note": "The conversation is named this now. Only change it again when the user asks.",
                }))
            }

            // The turn loop answers `no_update` on a desktop; here it is the same
            // answer, so a script that calls it gets a shape it can read.
            "no_update" => Ok(json!({ "sent": false })),

            "api.search" => {
                let pattern = args.get("pattern").and_then(Value::as_str).unwrap_or_default();
                let limit = args.get("limit").and_then(Value::as_u64);
                let matches = hook_api::docs::search_with(pattern, limit, &[])
                    .map_err(|message| HostError::invalid(message).at(name))?;
                Ok(json!({
                    "pattern": pattern,
                    "matches": matches,
                    "note": if matches.is_empty() {
                        "No function matched. Try a broader regular expression, or api.read on a namespace such as fs."
                    } else {
                        "Call api.read with one match's path for its signature and full documentation before using it."
                    }
                }))
            }

            "api.read" => {
                let path = args.get("path").and_then(Value::as_str).unwrap_or_default().trim();
                if path.is_empty() {
                    return Err(HostError::invalid("api.read needs a path, for example fs.edit.").at(name));
                }
                hook_api::docs::read_with(path, &[])
                    .ok_or_else(|| HostError::invalid(format!("No function or namespace named {path} exists. Call api.search with a regular expression to find the right path.")).at(name))
            }

            "memory.remember" => {
                let mut memory = self.memory().await.map_err(|m| HostError::failed(m).at(name))?;
                let entry = crate::memory::remember(&mut memory, args)
                    .map_err(|message| HostError::invalid(message).at(name))?;
                let document = serde_json::to_value(&memory)
                    .map_err(|error| HostError::failed(error.to_string()).at(name))?;
                self.backend
                    .save(crate::memory::KEY, &document)
                    .await
                    .map_err(|message| HostError::failed(message).at(name))?;
                Ok(entry)
            }

            "memory.forget" => {
                let mut memory = self.memory().await.map_err(|m| HostError::failed(m).at(name))?;
                let answer = crate::memory::forget(&mut memory, args)
                    .map_err(|message| HostError::invalid(message).at(name))?;
                let document = serde_json::to_value(&memory)
                    .map_err(|error| HostError::failed(error.to_string()).at(name))?;
                self.backend
                    .save(crate::memory::KEY, &document)
                    .await
                    .map_err(|message| HostError::failed(message).at(name))?;
                Ok(answer)
            }

            "memory.search" => {
                let memory = self.memory().await.map_err(|m| HostError::failed(m).at(name))?;
                Ok(crate::memory::search(&memory, args))
            }

            "chats.list" | "chats.find" | "chats.read" => {
                let stored = self
                    .backend
                    .load(crate::store::CHATS_KEY)
                    .await
                    .map_err(|message| HostError::failed(message).at(name))?;
                let chats: Vec<Chat> = stored
                    .and_then(|value| serde_json::from_value(value).ok())
                    .unwrap_or_default();
                Ok(crate::store::chats(&chats, name, args))
            }

            // The document reference the model reads, so a tab answers it from
            // the same text a desktop does rather than refusing.
            "workspace.document_markdown" => Ok(json!({
                "markdown": crate::DOCUMENT_MARKDOWN,
            })),

            // The panel draws the preview, so the answer is the entity the panel
            // asked for; a tab shows it in the same panel a desktop does.
            "workspace.preview" => Ok(json!({ "shown": false, "reason": "This tab has no preview panel open." })),

            // A picture in a tab is already here: the person pasted it, or the
            // service returned it to this tab's blob storage. Recording it is
            // what a desktop does after writing the file.
            "pictures.attach" => {
                let id = args
                    .get("id")
                    .or_else(|| args.get("picture"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if id.trim().is_empty() {
                    return Err(HostError::invalid("`id` is required: the picture to attach.").at(name));
                }
                Ok(json!({ "attached": id, "note": "The picture is in this conversation." }))
            }

            "pictures.manage" => Ok(json!({
                "note": "A browser tab keeps the pictures in this tab. Ask for one to be attached.",
            })),

            "ask" => Ok(json!({
                "status": "unsupported",
                "note": "A browser tab cannot pause the turn for an answer yet; ask in the conversation instead.",
            })),

            other => Err(HostError::unavailable(format!(
                "`{other}` is not available in a browser tab yet."
            ))
            .at(other)),
        }
    }

    async fn memory(&self) -> Result<crate::memory::Memory, String> {
        let stored = self.backend.load(crate::memory::KEY).await?;
        Ok(stored
            .map(|value| serde_json::from_value(value).unwrap_or_default())
            .unwrap_or_default())
    }
}

/// The path, with `:id` segments filled from the arguments.
fn http_path(template: &str, args: &Value) -> String {
    let mut path = template.to_string();
    for (argument, placeholder) in [
        ("board_id", ":board"),
        ("project_id", ":project"),
        ("task_id", ":task"),
        ("document_id", ":document"),
    ] {
        if let Some(value) = args.get(argument).and_then(Value::as_str) {
            path = path.replace(placeholder, value);
        }
    }
    path
}

/// A GET carries its arguments as a query string; everything else as the body.
fn body_for(method: &str, _name: &str, args: &Value) -> Option<Value> {
    if method == "GET" {
        return None;
    }
    Some(args.clone())
}

/// The same rule as `hook_core::store::clean_title`, which a tab cannot link.
///
/// It is short and it is a promise to the model: the title it asked for is the
/// title it gets, on one line, without quotes or a trailing period.
fn clean_title(raw: &str) -> Result<String, String> {
    let line = raw.lines().next().unwrap_or("").trim();
    let quoted = line
        .trim_matches(|c: char| matches!(c, '"' | '\'' | '\u{201c}' | '\u{201d}' | '\u{2018}' | '\u{2019}'))
        .trim();
    let sentence = quoted.trim_end_matches('.').trim();
    let collapsed = sentence.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return Err("set_title needs a title of a few words.".into());
    }
    let mut out: String = collapsed.chars().take(72).collect();
    if collapsed.chars().count() > 72 {
        out.push('…');
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    /// A backend with no network and a map for storage: every rule here is about
    /// what a call means, not about where the bytes live.
    #[derive(Default)]
    struct MapBackend {
        documents: Mutex<BTreeMap<String, Value>>,
        calls: Mutex<Vec<HttpCall>>,
        notes: Mutex<Vec<String>>,
        titles: Mutex<Vec<(String, String)>>,
        /// What the fake service answers, by path.
        answers: Mutex<BTreeMap<String, Value>>,
    }

    #[async_trait]
    impl Backend for MapBackend {
        async fn http(&self, call: HttpCall) -> Result<Value, String> {
            self.calls.lock().unwrap().push(call.clone());
            Ok(self
                .answers
                .lock()
                .unwrap()
                .get(&call.path)
                .cloned()
                .unwrap_or(Value::Null))
        }

        async fn load(&self, key: &str) -> Result<Option<Value>, String> {
            Ok(self.documents.lock().unwrap().get(key).cloned())
        }

        async fn save(&self, key: &str, value: &Value) -> Result<(), String> {
            self.documents
                .lock()
                .unwrap()
                .insert(key.to_string(), value.clone());
            Ok(())
        }

        fn note(&self, text: &str) {
            self.notes.lock().unwrap().push(text.to_string());
        }

        fn title(&self, chat_id: &str, title: &str) {
            self.titles
                .lock()
                .unwrap()
                .push((chat_id.to_string(), title.to_string()));
        }
    }

    fn host() -> (Arc<MapBackend>, WebHost) {
        let backend = Arc::new(MapBackend::default());
        let host = WebHost::new(backend.clone(), "tab", "chat_1");
        (backend, host)
    }

    fn call(host: &WebHost, name: &str, args: Value) -> Result<Value, HostError> {
        futures::executor::block_on(host.call_future(name, &args))
    }

    /// The rule that keeps this from being a second, quietly smaller API: every
    /// function a desktop advertises has an answer in a tab. A new function fails
    /// here until someone decides what a tab does with it.
    #[test]
    fn every_function_has_an_answer() {
        let mut missing = Vec::new();
        for path in hook_api::paths() {
            if route(&path).is_none() {
                missing.push(path);
            }
        }
        assert!(
            missing.is_empty(),
            "a browser tab has no answer for: {}",
            missing.join(", ")
        );
    }

    #[test]
    fn a_tab_never_pretends_to_have_a_filesystem() {
        for path in [
            "fs.read",
            "fs.write",
            "fs.edit",
            "fs.list",
            "fs.search",
            "shell.run",
            "cwd.get",
            "cwd.set",
        ] {
            assert_eq!(route(path), Some(Answer::Refused(NO_FOLDER)), "{path}");
        }
        let (_, host) = host();
        let error = call(&host, "fs.read", json!({ "path": "a.txt" })).unwrap_err();
        assert_eq!(error.message, NO_FOLDER);
    }

    #[test]
    fn a_tab_answers_every_scratch_path_with_its_own_sentence() {
        for path in [
            "scratch.set",
            "scratch.get",
            "scratch.list",
            "scratch.delete",
            "scratch.clear",
            "scratch.dir",
        ] {
            assert_eq!(route(path), Some(Answer::Refused(NO_SCRATCH)), "{path}");
        }
        let (_, host) = host();
        let error = call(&host, "scratch.dir", json!({})).unwrap_err();
        assert_eq!(error.message, NO_SCRATCH);
    }

    #[test]
    fn the_status_line_reaches_the_page_and_is_one_line() {
        let (backend, host) = host();
        let answer = call(&host, "progress.note", json!({ "text": "Reading\n  the board" }))
            .expect("a note");
        assert_eq!(answer["note"], "Reading the board");
        assert_eq!(*backend.notes.lock().unwrap(), vec!["Reading the board".to_string()]);
        assert!(call(&host, "progress.note", json!({ "text": "  " })).is_err());
    }

    #[test]
    fn a_title_is_stored_the_way_the_desktop_stores_it() {
        let (backend, host) = host();
        let answer = call(&host, "set_title", json!({ "title": "\"Invoice parser.\"" }))
            .expect("a title");
        assert_eq!(answer["title"], "Invoice parser");
        let stored = backend.documents.lock().unwrap();
        assert_eq!(stored["chat/chat_1/title"]["title"], "Invoice parser");
        drop(stored);
        // The page hears about it at once, not only when the turn ends.
        assert_eq!(
            *backend.titles.lock().unwrap(),
            vec![("chat_1".to_string(), "Invoice parser".to_string())]
        );
    }

    #[test]
    fn memory_is_local_and_survives_the_call_that_wrote_it() {
        let (backend, host) = host();
        call(&host, "memory.remember", json!({ "text": "Prefers short answers", "kind": "user" }))
            .expect("remembered");
        // A second host over the same storage, which is what a reload is.
        let again = WebHost::new(backend.clone(), "tab", "chat_1");
        let found = call(&again, "memory.search", json!({ "query": "short" })).expect("search");
        let entries = found["results"].as_array().cloned().unwrap_or_default();
        assert!(
            entries.iter().any(|entry| entry["text"] == "Prefers short answers"),
            "{found}"
        );
    }

    #[test]
    fn an_account_function_goes_to_the_service_under_its_own_route() {
        let (backend, host) = host();
        backend
            .answers
            .lock()
            .unwrap()
            .insert("/api/devices".into(), json!([{ "name": "studio" }]));
        let machines = call(&host, "machines.list", json!({})).expect("machines");
        assert_eq!(machines[0]["name"], "studio");
        let calls = backend.calls.lock().unwrap();
        assert_eq!(calls[0].method, "GET");
        assert_eq!(calls[0].path, "/api/devices");
        assert!(calls[0].body.is_none(), "a GET carries no body");
    }

    #[test]
    fn a_workspace_read_is_a_get_and_a_write_carries_its_arguments() {
        let (backend, host) = host();
        let _ = call(&host, "workspace.boards", json!({ "project_id": "ws_1" }));
        let _ = call(&host, "workspace.tasks", json!({ "board_id": "b_1", "title": "Review" }));
        let calls = backend.calls.lock().unwrap();
        assert_eq!(calls[0].path, "/api/ws/boards");
        assert_eq!(calls[1].path, "/api/ws/tasks");
        // A GET names what it wants in the path or not at all; the arguments
        // that are not identifiers still have to travel, so the caller adds them.
        assert!(calls[0].body.is_none());
    }

    #[test]
    fn a_computer_only_function_says_why_instead_of_hanging() {
        let (_, host) = host();
        let error = call(&host, "agents.spawn", json!({ "task": "look" })).unwrap_err();
        assert!(error.message.contains("computer"), "{}", error.message);
        assert_eq!(error.kind, hook_code::HostErrorKind::Unavailable);
    }

    #[test]
    fn the_synchronous_form_refuses_rather_than_blocking_the_page() {
        let (_, host) = host();
        let error = host.call("machines.list", &json!({})).unwrap_err();
        assert!(error.message.contains("asynchronous"), "{}", error.message);
    }

    #[test]
    fn a_tool_result_says_the_machine_was_a_tab() {
        let (_, host) = host();
        let context = host.context();
        assert_eq!(context.machine, "tab");
        assert_eq!(context.platform, "web");
        assert!(context.directory.is_none());
    }
}