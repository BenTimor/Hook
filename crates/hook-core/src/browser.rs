//! Reading a browser tab — and, through the DevTools protocol, doing something
//! to it — from wherever the question was asked.
//!
//! A page lives in a browser, and a browser lives on one machine. Any chat on
//! the account may ask for one: the phone names a desktop, a desktop names
//! itself, and the machine that actually has the browser answers. That rail is
//! the relay (`remote.rs::handle`), the same one the coding agents use, because
//! a browser is a thing a machine has, not a thing a chat has.
//!
//! The half in this file is the machine's side of it. The browser is a *client*
//! of the channel (`channel.rs`), so the host cannot reach into it; what it can
//! do is leave a task in a queue and wait. The browser asks for work
//! (`GET /browser/tasks`), runs it in its own process, and answers
//! (`POST /browser/tasks/<id>`). That is the whole protocol, and it is why a
//! read works whether the question came from the dock, the app, or a phone.
//!
//! What travels with a message is the page's *identity* — address, title, the
//! highlight — and never the page: a model that received every page would spend
//! the conversation's budget on pages nobody asked about, and the text would be
//! in the history and the sync payload forever. A tool asks for the part it
//! wants and gets it as a slice.
//!
//! Two of those tools are not slices at all. `run_js` evaluates a script the
//! model wrote, with [`AGENT_RUNTIME`] installed in the page so that a handful
//! of lines does something useful; `browser_cdp` sends one raw DevTools protocol
//! command. They are the seam the rest of the tool set can be built on, which is
//! why a new capability is a change here and not a change in Chromium.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use hook_code::{Host, HostCall, HostError, HostErrorKind, HostResponse, Limits};
use serde_json::{json, Value};

use crate::state::{lock, AppState};

/// How much of one call's arguments and result is kept in the execution record.
/// The same figure `hook-code`'s two runtimes use.
const RECORD_VALUE_BYTES: usize = 8 * 1024;

/// How much of a page the browser sends back in one read. A long documentation
/// page fits; a feed does not, which is what `offset` is for.
pub const MAX_PAGE_CHARS: usize = 200_000;

/// How much of it one tool call shows the model unless it asks for more, and
/// the most it may ask for. A page is paged, not pasted.
pub const SLICE_CHARS: usize = 8_000;
pub const MAX_SLICE_CHARS: usize = 40_000;

/// How many hits a search reports, and how many it looks at to say how many
/// there were.
const MAX_HITS: usize = 10;
const COUNTED_HITS: usize = 50;

/// How long a tool waits for a browser. Long enough for a big page to be read,
/// short enough that a closed browser fails the tool instead of hanging a turn.
const ANSWER_WAIT: Duration = Duration::from_secs(20);

/// How long a protocol call may take. A script the model wrote can wait on the
/// page's own network. Everything here is kept under the relay's 60-second RPC
/// budget (`server/relay.mjs`, RPC_TIMEOUT_MS) so a controller on another machine
/// gets the browser's answer rather than a timeout from the server.
const CDP_WAIT: Duration = Duration::from_secs(50);

/// The budget a script gets when it does not ask for one, and the most it may
/// ask for. The protocol's own timeout is what actually stops a runaway loop.
const EVAL_BUDGET_MS: u64 = 20_000;
const EVAL_MAX_MS: u64 = 40_000;

/// How long waitForText waits when the caller does not choose, and the cap
/// that keeps the page's promise inside the browser's 50 s protocol budget.
const WAIT_DEFAULT_MS: u64 = 10_000;
const WAIT_MAX_MS: u64 = 30_000;

/// How much of a script's answer the model reads. A whole document is a file,
/// not a chat message.
const MAX_RESULT_CHARS: usize = 60_000;

/// How long a navigation waits for the page to say it has loaded. A page that
/// takes longer is answered as still loading, which is the truth and is the
/// model's next question rather than a reason to hold the call open.
const SETTLE_WAIT: Duration = Duration::from_secs(15);

/// How long `browser.open` gives a new tab to appear, commit its real page and
/// answer from its document. Slow SPAs still reach `complete` here; waiting for
/// their content is `waitForText`'s job, not the tab command's.
const OPEN_READY_WAIT: Duration = Duration::from_secs(20);

/// How long after its last poll a browser still counts as attached. The poller
/// asks every few seconds; this is what "it is running" means to a tool.
const ATTACHED_FOR: Duration = Duration::from_secs(12);

/// What a tool is told when the browser is polling (so it is running) but did
/// not answer a task in time. It must not blame a frozen window: the usual
/// cause is one tab blocked by a JavaScript dialog or a script that never
/// finishes, and closing or answering that tab is the way out.
fn unanswered(wait: Duration) -> String {
    format!(
        "Hook Browser did not answer within {} seconds. A JavaScript dialog on the tab, a script that never finishes or a page busy with its own work is the usual reason: call browser.tabs to see the tabs (one with a dialog open says so), answer it with browser.cdp Page.handleJavaScriptDialog, or close the tab with browser.close.",
        wait.as_secs()
    )
}

struct Queued {
    id: String,
    task: Value,
}

/// The same clip `hook-code` applies to a recorded call: a file read does not
/// need to be stored twice, and the record is for maintainers.
fn clip_value(value: &Value, max_bytes: usize) -> Value {
    let text = serde_json::to_string(value).unwrap_or_default();
    if text.len() <= max_bytes {
        return value.clone();
    }
    let clipped: String = text.chars().take(max_bytes).collect();
    Value::String(format!("{clipped}… ({} bytes)", text.len()))
}

/// One script the browser is running for this process.
///
/// The sandbox is in the page, so a host call cannot be answered where it is
/// made: it arrives on the channel (`POST /browser/runtime/<id>/call`), is
/// looked up here, and is answered by the host that started the run — the same
/// `Host` a local script would have used. That is what keeps a script's
/// behaviour the same whichever side of the window it runs on.
struct RunDesk {
    host: Arc<dyn Host>,
    cancel: hook_code::Cancellation,
    started: Instant,
    deadline: Instant,
    max_calls: usize,
    /// One row per call, reserved before the host is asked so the cap cannot be
    /// raced by a page that posts two calls at once.
    calls: Mutex<Vec<HostCall>>,
}

impl RunDesk {
    fn over(&self) -> bool {
        self.cancel.is_cancelled() || Instant::now() >= self.deadline
    }
}

#[derive(Default)]
struct Inner {
    queue: VecDeque<Queued>,
    /// Tools waiting on an answer, by task id.
    waiting: HashMap<String, tokio::sync::oneshot::Sender<Value>>,
    /// Scripts running in the page, by run id.
    runs: HashMap<String, Arc<RunDesk>>,
    last_poll: Option<Instant>,
}

///
/// The queue a browser polls, and the tools that wait on it.
#[derive(Default)]
pub struct BrowserTasks {
    inner: Mutex<Inner>,
    next_id: AtomicU64,
    wake: tokio::sync::Notify,
}

impl BrowserTasks {
    pub fn new() -> Self {
        Self::default()
    }

    /// Leaves a task for the browser and waits for its answer. The reply is the
    /// browser's own JSON: `{"ok": true, ...}` or `{"ok": false, "error": "…"}`.
    pub async fn ask(&self, op: Value) -> Result<Value, String> {
        self.ask_with(op, ANSWER_WAIT).await
    }

    /// `ask`, with a budget of its own: reading a page is quick, and a script
    /// the model wrote is not.
    pub async fn ask_with(&self, op: Value, wait: Duration) -> Result<Value, String> {
        let (id, receiver) = self.leave(op);
        self.wait(&id, receiver, wait).await
    }

    /// Leaves a task for the browser and returns its id and the channel its
    /// answer arrives on.
    ///
    /// Split from [`BrowserTasks::wait`] because a script run has to know its id
    /// *before* it waits: the id is what a host call from the page names, and a
    /// page that called an API function before the id existed could not reach the
    /// host that started it.
    pub fn leave(&self, op: Value) -> (String, tokio::sync::oneshot::Receiver<Value>) {
        let id = format!("page{}", self.next_id.fetch_add(1, Ordering::Relaxed) + 1);
        let mut task = op;
        if let Some(object) = task.as_object_mut() {
            object.insert("id".into(), json!(id));
        }
        let (sender, receiver) = tokio::sync::oneshot::channel();
        {
            let mut inner = lock(&self.inner);
            inner.waiting.insert(id.clone(), sender);
            inner.queue.push_back(Queued {
                id: id.clone(),
                task,
            });
        }
        self.wake.notify_one();
        (id, receiver)
    }

    /// Waits for the browser's answer to one task.
    pub async fn wait(
        &self,
        id: &str,
        receiver: tokio::sync::oneshot::Receiver<Value>,
        wait: Duration,
    ) -> Result<Value, String> {
        match tokio::time::timeout(wait, receiver).await {
            Ok(Ok(answer)) => Ok(answer),
            Ok(Err(_)) => Err("The browser dropped that request.".into()),
            Err(_) => {
                self.forget(id);
                Err(if self.attached() {
                    unanswered(wait)
                } else {
                    "Hook Browser is not running on that machine.".into()
                })
            }
        }
    }

    /// The next task for the browser, or none. Called by the poll route, which
    /// is also what tells us a browser is alive: an idle poll is the heartbeat.
    pub fn next(&self) -> Option<Value> {
        let mut inner = lock(&self.inner);
        inner.last_poll = Some(Instant::now());
        inner.queue.pop_front().map(|row| row.task)
    }

    /// `next`, held open for up to `wait` so an idle browser is one request per
    /// `wait` instead of a busy loop. A task enqueued meanwhile wakes it.
    pub async fn next_waiting(&self, wait: Duration) -> Option<Value> {
        let deadline = Instant::now() + wait;
        loop {
            if let Some(task) = self.next() {
                return Some(task);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            // A notify that lands between the pop and this call is kept by the
            // permit, so the wait cannot miss a task that just arrived.
            let _ = tokio::time::timeout(left, self.wake.notified()).await;
        }
    }

    /// The browser's answer to one task. An unknown id is a browser answering a
    /// request that already timed out, which is not an error worth logging.
    pub fn answer(&self, id: &str, body: Value) {
        if let Some(sender) = lock(&self.inner).waiting.remove(id) {
            let _ = sender.send(body);
        }
    }

    /// Announces a script the page is about to run, so its host calls have
    /// somewhere to land. The ticket deregisters it when the run is over.
    pub fn park(
        self: &Arc<Self>,
        id: &str,
        host: Arc<dyn Host>,
        limits: &Limits,
        cancel: hook_code::Cancellation,
    ) -> RunTicket {
        let started = Instant::now();
        let desk = Arc::new(RunDesk {
            host,
            cancel,
            started,
            deadline: started + limits.timeout,
            max_calls: limits.max_host_calls,
            calls: Mutex::new(Vec::new()),
        });
        lock(&self.inner).runs.insert(id.to_string(), desk);
        RunTicket {
            tasks: self.clone(),
            id: id.to_string(),
        }
    }

    /// One API call a script in the page made, answered by the host that started
    /// the run.
    ///
    /// The envelope is the one both sandboxes return, so a script's `try`/`catch`
    /// behaves the same here as in QuickJS: `{"ok":true,"value":…}` or
    /// `{"ok":false,"error":{…}}`. A call that names a run this process has
    /// already forgotten is told so rather than left hanging.
    pub async fn call_future(self: &Arc<Self>, run_id: &str, name: &str, args: &Value) -> Value {
        let desk = match lock(&self.inner).runs.get(run_id) {
            Some(desk) => desk.clone(),
            None => {
                return HostResponse::Err {
                    error: HostError::new(
                        HostErrorKind::Failed,
                        "this script is no longer running",
                    )
                    .with_code("run_finished")
                    .at(name),
                }
                .value()
            }
        };

        if desk.cancel.is_cancelled() {
            return HostResponse::Err {
                error: HostError::cancelled().at(name),
            }
            .value();
        }
        if Instant::now() >= desk.deadline {
            return HostResponse::Err {
                error: HostError::new(HostErrorKind::Failed, "the execution deadline passed")
                    .with_code("timeout")
                    .at(name),
            }
            .value();
        }

        // The cap is enforced by reserving the row first: a page can post two
        // calls before either is answered, and counting afterwards would let
        // both through.
        let index = {
            let mut calls = lock(&desk.calls);
            if calls.len() >= desk.max_calls {
                return HostResponse::Err {
                    error: HostError::new(
                        HostErrorKind::Failed,
                        format!(
                            "this execution reached its host-call limit of {}",
                            desk.max_calls
                        ),
                    )
                    .with_code("host_call_limit")
                    .at(name),
                }
                .value();
            }
            calls.push(HostCall {
                name: name.to_string(),
                args: clip_value(args, RECORD_VALUE_BYTES),
                result: None,
                error: None,
                started_ms: desk.started.elapsed().as_millis() as u64,
                duration_ms: 0,
            });
            calls.len() - 1
        };

        let asked = Instant::now();
        // The host's `call` is synchronous and may wait on this same runtime:
        // `EngineHost::call` blocks on the tool it runs (a browser read waits
        // for this browser to poll for the task; a shell call for the machine).
        // Awaiting that inline on a runtime thread deadlocks or panics, so it
        // runs on a blocking thread — the `Host` contract's own shape: "a host
        // on a thread of its own blocks inside call".
        let host = desk.host.clone();
        let called = name.to_string();
        let given = args.clone();
        let outcome = crate::rt::spawn_blocking(move || host.call(&called, &given))
            .await
            .unwrap_or_else(|error| {
                Err(HostError::failed(format!(
                    "the host call did not finish: {error}"
                )))
            });
        let elapsed = asked.elapsed().as_millis() as u64;

        let response = match outcome {
            Ok(value) => {
                let clipped = clip_value(&value, RECORD_VALUE_BYTES);
                let mut calls = lock(&desk.calls);
                if let Some(row) = calls.get_mut(index) {
                    row.result = Some(clipped);
                    row.duration_ms = elapsed;
                }
                HostResponse::Ok { value }
            }
            Err(error) => {
                let mut calls = lock(&desk.calls);
                if let Some(row) = calls.get_mut(index) {
                    row.error = Some(error.clone());
                    row.duration_ms = elapsed;
                }
                HostResponse::Err { error }
            }
        };

        // A turn stopped while a call was in flight: the script is about to be
        // abandoned, so it is told rather than given an answer it will not use.
        if desk.over() {
            return HostResponse::Err {
                error: if desk.cancel.is_cancelled() {
                    HostError::cancelled()
                } else {
                    HostError::new(HostErrorKind::Failed, "the execution deadline passed")
                        .with_code("timeout")
                }
                .at(name),
            }
            .value();
        }

        response.value()
    }

    /// Whether a browser has polled recently.
    pub fn attached(&self) -> bool {
        lock(&self.inner)
            .last_poll
            .map(|at| at.elapsed() < ATTACHED_FOR)
            .unwrap_or(false)
    }

    pub(crate) fn forget(&self, id: &str) {
        let mut inner = lock(&self.inner);
        inner.waiting.remove(id);
        inner.runs.remove(id);
        inner.queue.retain(|row| row.id != id);
    }
}

/// A script in flight. Dropping it deregisters the run, so a page that answers
/// late finds nothing and a turn that finished cannot leak its host.
pub struct RunTicket {
    tasks: Arc<BrowserTasks>,
    id: String,
}

impl RunTicket {
    /// The calls the run made, and the end of it.
    ///
    /// Taken before the ticket drops, because dropping the ticket removes the
    /// desk — and the record with it.
    pub fn take_calls(self) -> Vec<HostCall> {
        let calls = {
            let inner = lock(&self.tasks.inner);
            inner
                .runs
                .get(&self.id)
                .map(|desk| std::mem::take(&mut *lock(&desk.calls)))
                .unwrap_or_default()
        };
        calls
    }
}

impl Drop for RunTicket {
    fn drop(&mut self) {
        lock(&self.tasks.inner).runs.remove(&self.id);
    }
}

/// What a tool asks the browser for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    Tabs,
    Read,
    Find,
    /// A script the model wrote, run with [`AGENT_RUNTIME`] installed.
    Eval,
    /// Fill one text field: replace its whole content (native setter plus
    /// input/change for inputs, the editing pipeline for contenteditable).
    Fill,
    /// Type into one field, one character at a time, after what it holds.
    Type,
    /// Put local files into a page's file input through one CDP session.
    Upload,
    /// One raw DevTools protocol command.
    Cdp,
    /// A new foreground tab, beside the one the call names.
    OpenTab,
    CloseTab,
    /// Move a hidden tab into the visible strip and select it.
    ShowTab,
    /// Select a tab and bring its window forward.
    FocusTab,
    Navigate,
    /// Wait until text/a pattern appears or disappears from the visible page.
    Wait,
    /// What a tab looks like now, as a PNG the chat shows and the model sees.
    Screenshot,
}

impl Op {
    pub fn parse(method: &str) -> Option<Op> {
        match method {
            "list_tabs" | "browser.tabs" => Some(Op::Tabs),
            "read_page" | "browser.read" => Some(Op::Read),
            "find_in_page" | "browser.find" => Some(Op::Find),
            "run_js" | "browser.eval" => Some(Op::Eval),
            "browser_fill" | "browser.fill" => Some(Op::Fill),
            "browser_type" | "browser.type" => Some(Op::Type),
            "browser_upload" | "browser.upload" => Some(Op::Upload),
            "browser_cdp" | "browser.cdp" => Some(Op::Cdp),
            "open_tab" | "browser.open" => Some(Op::OpenTab),
            "close_tab" | "browser.close" => Some(Op::CloseTab),
            "show_tab" | "browser.show" => Some(Op::ShowTab),
            "switch_tab" | "browser.focus" => Some(Op::FocusTab),
            "navigate" | "browser.navigate" => Some(Op::Navigate),
            "wait_for_text" | "browser.waitForText" => Some(Op::Wait),
            "screenshot_tab" | "browser.screenshot" => Some(Op::Screenshot),
            _ => None,
        }
    }

    /// The relay method a controller asks for this op. One name per op, so a
    /// phone and the dock cannot disagree about what they are asking for.
    pub fn method(self) -> &'static str {
        match self {
            Op::Tabs => "browser.tabs",
            Op::Read => "browser.read",
            Op::Find => "browser.find",
            Op::Eval => "browser.eval",
            Op::Fill => "browser.fill",
            Op::Type => "browser.type",
            Op::Upload => "browser.upload",
            Op::Cdp => "browser.cdp",
            Op::OpenTab => "browser.open",
            Op::CloseTab => "browser.close",
            Op::ShowTab => "browser.show",
            Op::FocusTab => "browser.focus",
            Op::Navigate => "browser.navigate",
            Op::Wait => "browser.waitForText",
            Op::Screenshot => "browser.screenshot",
        }
    }

    /// How long this op gets. A page read is milliseconds; a script the model
    /// wrote may wait on the page's own network. A controller on another machine
    /// uses this to decide how long to hold its own request open.
    pub fn budget(self) -> Duration {
        match self {
            Op::Tabs | Op::Read | Op::Find | Op::CloseTab | Op::ShowTab | Op::FocusTab => ANSWER_WAIT,
            Op::Eval | Op::Fill | Op::Type | Op::Upload | Op::Cdp | Op::OpenTab | Op::Navigate | Op::Wait | Op::Screenshot => CDP_WAIT,
        }
    }
}

/// One tab, as the model sees it: its short stable id plus the page identity.
fn tab_row(row: &Value) -> Value {
    let mut out = json!({
        "id": row.get("id").cloned().unwrap_or(Value::Null),
        "title": row.get("title").cloned().unwrap_or(Value::Null),
        "url": row.get("url").cloned().unwrap_or(Value::Null),
        "active": row.get("active").cloned().unwrap_or(json!(false)),
        "hidden": row.get("hidden").and_then(Value::as_bool).unwrap_or(false),
    });
    // A tab whose page is blocked by a JavaScript dialog says so, so the model
    // sees which tab needs an answer instead of only a timeout.
    if let Some(dialog) = row.get("dialog") {
        if !dialog.is_null() {
            out["dialog"] = dialog.clone();
        }
    }
    out
}

/// Runs a page tool on the machine that has the browser. Shared by the local
/// path in `tools.rs` and the relay path in `remote.rs`, so a phone and the dock
/// ask the same questions and get the same answers.
pub async fn perform(state: &AppState, op: Op, params: &Value) -> Result<Value, String> {
    if !state.capabilities.browser {
        return Err(
            "Hook Browser is not running in this process. Name a machine that has it."
                .to_string(),
        );
    }

    match op {
        Op::Tabs => {
            let answer = state.browser.ask(json!({ "op": "tabs" })).await?;
            if answer.get("ok").and_then(Value::as_bool) != Some(true) {
                return Err(say(&answer, "The browser could not list its tabs."));
            }
            let rows: Vec<Value> = answer
                .get("tabs")
                .and_then(Value::as_array)
                .map(|rows| rows.iter().map(tab_row).collect())
                .unwrap_or_default();
            if rows.is_empty() {
                return Ok(json!({
                    "tabs": [],
                    "message": "The browser has no tabs open.",
                }));
            }
            let active = rows
                .iter()
                .find(|row| row.get("active").and_then(Value::as_bool) == Some(true))
                .and_then(|row| row.get("id").cloned());
            Ok(json!({
                "tabs": rows,
                "count": rows.len(),
                "active": active,
                "hint": "Pass a tab's id as `tab` to read_page, find_in_page, screenshot_tab, run_js, browser_cdp, navigate, open_tab, switch_tab, close_tab or browser.run. Opening or closing other tabs never changes an id.",
            }))
        }
        Op::Read | Op::Find => {
            let tab = tab_arg(params)?;
            let answer = read(state, &tab).await?;
            match op {
                Op::Read => Ok(slice_answer(&answer, &tab, params)),
                Op::Find => {
                    let query = params
                        .get("query")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|q| !q.is_empty())
                        .ok_or("Search for what? Pass the words to look for.")?;
                    let pattern = params
                        .get("regex")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let text = answer.get("text").and_then(Value::as_str).unwrap_or("");
                    find_answer(&answer, &tab, text, query, pattern)
                }
                _ => unreachable!(),
            }
        }
        Op::Eval => eval(state, params).await,
        Op::Fill | Op::Type => write_field(state, params, op).await,
        Op::Upload => upload(state, params).await,
        Op::Cdp => cdp(state, params).await,
        Op::OpenTab => open_tab(state, params).await,
        Op::CloseTab => close_tab(state, params).await,
        Op::ShowTab => show_tab(state, params).await,
        Op::FocusTab => focus_tab(state, params).await,
        Op::Navigate => navigate(state, params).await,
        Op::Wait => wait_text(state, params).await,
        Op::Screenshot => screenshot(state, params).await,
    }
}

/// The browser's words for why it could not answer.
fn say(answer: &Value, fallback: &str) -> String {
    answer
        .get("error")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|error| !error.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| fallback.to_string())
}

/// Reads one tab's text. No cache on purpose: the page may have changed since
/// the last call (that is usually why the model is asking again), and an
/// extraction costs a few milliseconds, not a round trip to a server.
async fn read(state: &AppState, tab: &str) -> Result<Value, String> {
    let answer = state
        .browser
        .ask(json!({ "op": "read", "tab": tab, "chars": MAX_PAGE_CHARS }))
        .await?;
    if answer.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(say(&answer, "That page could not be read."));
    }
    Ok(answer)
}

fn slice_answer(answer: &Value, tab: &str, params: &Value) -> Value {
    let text = answer.get("text").and_then(Value::as_str).unwrap_or("");
    let total = text.chars().count();
    let offset = params
        .get("offset")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let limit = params
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(SLICE_CHARS)
        .clamp(1, MAX_SLICE_CHARS);
    let offset = offset.min(total);
    let slice: String = text.chars().skip(offset).take(limit).collect();
    let end = offset + slice.chars().count();
    json!({
        "tab": tab,
        "title": answer.get("title").cloned().unwrap_or(Value::Null),
        "url": answer.get("url").cloned().unwrap_or(Value::Null),
        "total": total,
        "offset": offset,
        "length": end - offset,
        "text": slice,
        "headings": answer.get("headings").cloned().unwrap_or(json!([])),
        "truncated": answer.get("truncated").cloned().unwrap_or(json!(false)),
        // The model can page without doing arithmetic, and a page that fits
        // says so by leaving this out.
        "next": if end < total { json!(end) } else { Value::Null },
    })
}

fn find_answer(answer: &Value, tab: &str, text: &str, query: &str, pattern: bool) -> Result<Value, String> {
    let source = if pattern {
        query.to_string()
    } else {
        regex::escape(query)
    };
    let compiled = regex::RegexBuilder::new(&source)
        .case_insensitive(true)
        .build()
        .map_err(|error| format!("“{query}” is not a valid pattern: {error}"))?;

    let mut hits = Vec::new();
    let mut total = 0usize;
    for found in compiled.find_iter(text) {
        total += 1;
        if hits.len() >= MAX_HITS || total > COUNTED_HITS {
            continue;
        }
        // Offsets are characters, because they are handed back to `read_page`'s
        // `offset` and to a person counting.
        let start = text[..found.start()].chars().count();
        let end = text[..found.end()].chars().count();
        let from = start.saturating_sub(150);
        let to = (end + 150).min(text.chars().count());
        let snippet: String = text.chars().skip(from).take(to - from).collect();
        hits.push(json!({
            "offset": start,
            "text": snippet.trim(),
        }));
    }

    Ok(json!({
        "tab": tab,
        "title": answer.get("title").cloned().unwrap_or(Value::Null),
        "url": answer.get("url").cloned().unwrap_or(Value::Null),
        "query": query,
        "regex": pattern,
        "total": total,
        "hits": hits,
        "message": if total == 0 {
            "No match on that page. Try a shorter word, or read it from the top."
        } else if total > hits.len() {
            "More matches than are shown; narrow the words or read around a hit's offset."
        } else {
            ""
        },
    }))
}

/// The helpers `run_js` installs into the page.
///
/// One file, embedded here, so the script a model writes is a handful of lines
/// against a documented object instead of a DOM recipe rebuilt every turn — and
/// so the recipes live somewhere they can be read, reviewed and changed without
/// a browser rebuild. It installs itself as `globalThis.__hook` once per
/// document; its element refs survive between calls, which is what makes
/// `__hook.snapshot()` followed by `__hook.click('e3')` work.
pub const AGENT_RUNTIME: &str = include_str!("../resources/browser-agent.js");

/// The version marker the runtime installs into `__hook.version`. A document
/// that already carries an older copy is upgraded in place; the unit test below
/// keeps this number and the file from drifting apart.
const RUNTIME_VERSION: u32 = 4;

/// The short stable id every page tool names, from `browser.tabs` (for example
/// `t3`). There is no implicit active tab: the caller has to say which one.
fn tab_arg(params: &Value) -> Result<String, String> {
    params
        .get("tab")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            "Name the tab id from browser.tabs (for example `t3`).".to_string()
        })
}

/// What `run_js` actually evaluates: the helpers when this document has none,
/// then the model's code inside an async function, so `await` and `return` both
/// work and the protocol waits for the promise.
fn eval_expression(code: &str) -> String {
    format!(
        "(function () {{\n\
         if (!globalThis.__hook ||\n\
             globalThis.__hook.version !== {RUNTIME_VERSION}) {{\n\
         {AGENT_RUNTIME}\n\
         }}\n\
         return (async () => {{\n\
         {code}\n\
         }})();\n\
         }})()"
    )
}

/// `run_js`: the page's own JavaScript, with the helpers installed.
async fn eval(state: &AppState, params: &Value) -> Result<Value, String> {
    let tab = tab_arg(params)?;
    let code = params
        .get("code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|code| !code.is_empty())
        .ok_or("Pass the JavaScript to run in `code`.")?;
    let budget = params
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .unwrap_or(EVAL_BUDGET_MS)
        .clamp(1_000, EVAL_MAX_MS);

    let answer = cdp_call(
        state,
        &tab,
        "Runtime.evaluate",
        json!({
            "expression": eval_expression(code),
            "awaitPromise": true,
            "returnByValue": true,
            // Scripts act on the page: a click, a clipboard write or a popup
            // only works when the browser counts the call as the user's.
            "userGesture": true,
            // The protocol stops a loop that never ends; the host's own wait is
            // only the backstop for a tab that stops answering entirely.
            "timeout": budget,
        }),
        Op::Eval.budget(),
    )
    .await
    .map_err(|error| {
        if error.contains("did not answer") {
            format!(
                "{error} A script that navigates the page, opens a dialog, or one that never finishes, is the usual reason."
            )
        } else {
            error
        }
    })?;
    shape_eval(answer)
}

/// The expression `browser.fill` or `browser.type` runs in the page: one
/// JSON string can carry a whole Store description without going through
/// run_js's script path. Both call the same in-page engine that `__hook`
/// exposes, so the tool and a script behave the same.
fn write_expression(call: &str, target: &str, text: &str, options: &Value) -> String {
    let target = serde_json::to_string(target).unwrap_or_default();
    let text = serde_json::to_string(text).unwrap_or_default();
    let options = serde_json::to_string(options).unwrap_or_else(|_| "{}".to_string());
    eval_expression(&format!("return __hook.{call}({target}, {text}, {options});"))
}

fn fill_expression(target: &str, text: &str, options: &Value) -> String {
    write_expression("fill", target, text, options)
}

fn type_expression(target: &str, text: &str, options: &Value) -> String {
    write_expression("type", target, text, options)
}

/// `browser.fill` and `browser.type`: the two ways to put text into an
/// <input>, <textarea> or contenteditable field, named by a snapshot `ref`
/// (which resolves inside open shadow DOM) or a CSS `selector` (searched there
/// too). `fill` replaces the field's whole content — the native value setter
/// plus input/change for inputs, the editing pipeline for contenteditable so a
/// newline is a real block/<br>; `type` types one character at a time after
/// what the field already holds. Both answer what the field holds afterwards:
/// `value`, `length`, `expected` and whether they `match`, so a field that
/// refused or collapsed the text is never reported as a plain success.
async fn write_field(state: &AppState, params: &Value, op: Op) -> Result<Value, String> {
    let tab = tab_arg(params)?;
    let verb = if op == Op::Fill { "fill" } else { "type into" };
    let text = params.get("text").and_then(Value::as_str).ok_or_else(|| {
        if op == Op::Fill {
            "Pass the text to put in the field as `text`.".to_string()
        } else {
            "Pass the text to type into the field as `text` (use fill to replace the field's content)."
                .to_string()
        }
    })?;
    let reference = params
        .get("ref")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let selector = params
        .get("selector")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|selector| !selector.is_empty());
    let (target, options) = match (reference, selector) {
        (Some(id), None) => (id, json!({ "refOnly": true })),
        (None, Some(selector)) => (selector, json!({ "selectorOnly": true })),
        (Some(_), Some(_)) => {
            return Err(format!(
                "Pass either a snapshot `ref` or a CSS `selector` to {verb}, not both."
            ))
        }
        (None, None) => {
            return Err(format!(
                "Name the field to {verb} with a snapshot `ref` or a CSS `selector`."
            ))
        }
    };
    let expression = if op == Op::Fill {
        fill_expression(target, text, &options)
    } else {
        type_expression(target, text, &options)
    };
    let answer = cdp_call(
        state,
        &tab,
        "Runtime.evaluate",
        json!({
            "expression": expression,
            "awaitPromise": true,
            "returnByValue": true,
            // Frameworks watch the user gesture too; a large paste into some
            // custom widgets is ignored without it.
            "userGesture": true,
        }),
        op.budget(),
    )
    .await?;
    let shaped = shape_eval(answer)?;
    let value = shaped.get("value").cloned().unwrap_or(Value::Null);
    if value.is_object() {
        Ok(value)
    } else {
        Ok(json!({ "ok": true, "value": value }))
    }
}

/// `browser.upload`: put local files into a page's file input. The browser
/// process owns the paths and the one attached CDP session that resolves the
/// input, validates accept/multiple, calls DOM.setFileInputFiles and reads the
/// selected FileList back.
async fn upload(state: &AppState, params: &Value) -> Result<Value, String> {
    let tab = tab_arg(params)?;
    let reference = params
        .get("ref")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let selector = params
        .get("selector")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|selector| !selector.is_empty());
    let (target, field) = match (reference, selector) {
        (Some(id), None) => (id, "ref"),
        (None, Some(selector)) => (selector, "selector"),
        (Some(_), Some(_)) => {
            return Err("Pass either a snapshot `ref` or a CSS `selector` to upload, not both.".to_string())
        }
        (None, None) => {
            return Err("Name the file input to upload into with a snapshot `ref` or a CSS `selector`.".to_string())
        }
    };
    let given = params
        .get("files")
        .and_then(Value::as_array)
        .ok_or("Pass the files to upload as an array of absolute paths in `files`.")?;
    let mut files: Vec<&str> = Vec::new();
    for item in given {
        let path = item
            .as_str()
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .ok_or("Every entry in `files` must be a non-empty path string.")?;
        files.push(path);
    }
    if files.is_empty() {
        return Err("Pass at least one absolute file path in `files`.".to_string());
    }
    let mut task = serde_json::Map::new();
    task.insert("op".into(), json!("upload"));
    task.insert("tab".into(), json!(tab));
    task.insert(field.into(), json!(target));
    task.insert("files".into(), json!(files));
    let answer = state.browser.ask(Value::Object(task)).await?;
    if answer.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(say(&answer, "The browser could not upload those files."));
    }
    let mut out = answer.get("result").cloned().unwrap_or_else(|| json!({}));
    if let Some(object) = out.as_object_mut() {
        object.insert("tab".into(), json!(tab));
    }
    Ok(out)
}

/// `browser_cdp`: one raw protocol command, for the corners the tools above do
/// not cover (pixels, emulation, downloads, trusted input events).
async fn cdp(state: &AppState, params: &Value) -> Result<Value, String> {
    let tab = tab_arg(params)?;
    let method = params
        .get("method")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|method| !method.is_empty())
        .ok_or("Name the DevTools protocol method, like `Page.captureScreenshot`.")?;
    let given = params
        .get("params")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if !given.is_object() {
        return Err("`params` has to be an object of protocol parameters.".to_string());
    }
    let result = cdp_call(state, &tab, method, given, Op::Cdp.budget()).await?;
    Ok(shape_cdp(result))
}

/// The raw rows of `op: tabs`, each carrying {id,title,url,active,window}.
async fn browser_tabs(state: &AppState) -> Result<Vec<Value>, String> {
    let answer = state.browser.ask(json!({ "op": "tabs" })).await?;
    if answer.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(say(&answer, "The browser could not list its tabs."));
    }
    Ok(answer
        .get("tabs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default())
}

fn row_id(row: &Value) -> &str {
    row.get("id").and_then(Value::as_str).unwrap_or("")
}

fn row_text<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(Value::as_str).unwrap_or("")
}

fn tab_gone(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    lower.contains("no longer open")
        || lower.contains("went away")
        || lower.contains("tab closed")
        || lower.contains("target closed")
}

/// `open_tab`: a new tab. A normal open creates a foreground tab in the strip
/// through the protocol's own `Target.createTarget`; `hidden: true` asks the
/// browser service for a real WebContents with the same profile and sessions
/// that stays out of every visible strip and never takes focus. Either way the
/// answer waits for the id, a committed real address (or a blank one when none
/// was asked for), and two stable ready probes before returning the title and
/// final URL.
async fn open_tab(state: &AppState, params: &Value) -> Result<Value, String> {
    let hidden = params
        .get("hidden")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let url = params
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let mut known: HashSet<String> = HashSet::new();
    let mut opened: Option<String> = None;
    let target;
    if hidden {
        let answer = state
            .browser
            .ask(json!({ "op": "open_hidden", "url": url }))
            .await?;
        if answer.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(say(
                &answer,
                "The browser could not open a hidden tab.",
            ));
        }
        let row = answer.get("result").cloned().unwrap_or(Value::Null);
        let id = row
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or("The browser opened a hidden tab without returning its id.")?;
        opened = Some(id.to_string());
        target = String::new();
    } else {
        let tab = tab_arg(params)?;
        known = browser_tabs(state)
            .await?
            .into_iter()
            .filter_map(|row| {
                let id = row_id(&row);
                (!id.is_empty()).then(|| id.to_string())
            })
            .collect();
        let created = cdp_call(
            state,
            &tab,
            "Target.createTarget",
            json!({ "url": url, "background": false, "newWindow": false }),
            Op::OpenTab.budget(),
        )
        .await
        .map_err(|error| {
            let lower = error.to_ascii_lowercase();
            if lower.contains("popup") || lower.contains("blocked") {
                format!("The browser blocked opening the tab: {error}")
            } else {
                format!("The browser could not open a tab: {error}")
            }
        })?;
        target = created
            .get("targetId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
    }

    let deadline = Instant::now() + OPEN_READY_WAIT;
    let blank = url.is_empty() || url == "about:blank";
    let mut last_error = String::new();
    let mut last_ready: Option<(String, String)> = None;
    let mut stable_hits = 0u32;

    loop {
        let rows = match browser_tabs(state).await {
            Ok(rows) => rows,
            Err(error) => {
                last_error = error;
                if Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
                continue;
            }
        };

        if opened.is_none() {
            let fresh: Vec<&Value> = rows
                .iter()
                .filter(|row| !known.contains(row_id(row)))
                .collect();
            if !fresh.is_empty() {
                // Opening a foreground tab makes it the selected one. Other
                // tabs may arrive in parallel only in the unrealistic case of
                // a person opening one at the same millisecond; prefer the row
                // whose address matches what was asked for.
                let picked = fresh
                    .iter()
                    .find(|row| same_page(row_text(row, "url"), url))
                    .or_else(|| {
                        fresh
                            .iter()
                            .find(|row| row.get("active").and_then(Value::as_bool) == Some(true))
                    })
                    .or_else(|| fresh.first())
                    .unwrap();
                let id = row_id(picked);
                if !id.is_empty() {
                    opened = Some(id.to_string());
                }
            }
        }

        if let Some(id) = opened.as_deref() {
            let row_exists = rows.iter().any(|row| row_id(row) == id);
            if !row_exists {
                return Err(format!(
                    "Tab {id} closed or crashed while it was opening. Open it again with browser.open."
                ));
            }
            match probe(state, id).await {
                Ok(value) => {
                    last_error.clear();
                    let ready = value.get("ready").and_then(Value::as_str).unwrap_or("");
                    let page_url = value.get("url").and_then(Value::as_str).unwrap_or("");
                    let title = value.get("title").and_then(Value::as_str).unwrap_or("");
                    let committed = blank || (!page_url.is_empty() && page_url != "about:blank");
                    if ready == "complete" && committed {
                        let state_now = (page_url.to_string(), title.to_string());
                        if last_ready.as_ref() == Some(&state_now) {
                            stable_hits += 1;
                        } else {
                            last_ready = Some(state_now);
                            stable_hits = 1;
                        }
                        if stable_hits >= 2 {
                            let returned_url = if blank && page_url.is_empty() {
                                "about:blank"
                            } else {
                                page_url
                            };
                            let mut out = json!({
                                "tab": id,
                                "title": title,
                                "url": returned_url,
                                "hidden": hidden,
                                "active": rows
                                    .iter()
                                    .find(|row| row_id(row) == id)
                                    .and_then(|row| row.get("active").cloned())
                                    .unwrap_or(json!(!hidden)),
                            });
                            if !hidden {
                                out["target"] = json!(target);
                            }
                            return Ok(out);
                        }
                    } else {
                        last_ready = None;
                        stable_hits = 0;
                    }
                }
                Err(error) => {
                    if tab_gone(&error) {
                        return Err(format!(
                            "Tab {id} closed or crashed while it was opening. Open it again with browser.open."
                        ));
                    }
                    last_error = error;
                }
            }
        }

        if Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }

    if let Some(id) = opened {
        let why = if last_error.is_empty() {
            last_ready
                .as_ref()
                .map(|(url, title)| format!("Last seen at {url} (“{title}”)."))
                .unwrap_or_else(|| "The page never reported that it was ready.".to_string())
        } else {
            format!("Last browser error: {last_error}")
        };
        Err(format!(
            "Tab {id} did not finish loading within {} seconds. {why}",
            OPEN_READY_WAIT.as_secs()
        ))
    } else {
        let why = if last_error.is_empty() {
            "The tab strip never showed a new tab.".to_string()
        } else {
            format!("Last browser error: {last_error}")
        };
        Err(format!(
            "The browser did not finish opening a new tab within {} seconds. {why}",
            OPEN_READY_WAIT.as_secs()
        ))
    }
}

/// Whether a just-opened tab is already showing `wanted`. A tab that has not
/// committed yet reports its address as empty or `about:blank`, and that is still
/// the new tab: it is the selected one.
fn same_page(found: &str, wanted: &str) -> bool {
    let found = found.trim();
    let wanted = wanted.trim();
    if wanted.is_empty() {
        return found.is_empty() || found == "about:blank";
    }
    if found.is_empty() || found == "about:blank" {
        return true;
    }
    found == wanted || found.starts_with(wanted)
}

/// `switch_tab`: select a tab and bring its window to the front.
async fn focus_tab(state: &AppState, params: &Value) -> Result<Value, String> {
    let tab = tab_arg(params)?;
    cdp_call(
        state,
        &tab,
        "Page.bringToFront",
        json!({}),
        Op::FocusTab.budget(),
    )
    .await?;
    Ok(json!({ "tab": tab, "active": true }))
}

/// `show_tab`: move a hidden tab into the visible strip and select it. The
/// browser process owns the hidden WebContents, and AddWebContents hands that
/// same WebContents to the strip, so the id never changes.
async fn show_tab(state: &AppState, params: &Value) -> Result<Value, String> {
    let tab = tab_arg(params)?;
    let answer = state
        .browser
        .ask(json!({ "op": "show", "tab": tab }))
        .await?;
    if answer.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(say(&answer, "The browser could not show that hidden tab."));
    }
    let mut out = answer.get("result").cloned().unwrap_or_else(|| json!({}));
    if let Some(object) = out.as_object_mut() {
        object.insert("tab".into(), json!(tab));
    }
    Ok(out)
}

/// `close_tab`: close one. A hidden tab is removed from the browser service's
/// own registry; a visible one is closed through the strip's Page.close. A
/// link that opened a second tab is not a reason to leave it behind.
async fn close_tab(state: &AppState, params: &Value) -> Result<Value, String> {
    let tab = tab_arg(params)?;
    let hidden = state
        .browser
        .ask(json!({ "op": "close_hidden", "tab": tab }))
        .await?;
    if hidden.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(json!({
            "closed": tab,
            "hidden": true,
            "note": "The hidden tab is closed. Other tabs keep their ids.",
        }));
    }
    cdp_call(state, &tab, "Page.close", json!({}), Op::CloseTab.budget()).await?;
    Ok(json!({
        "closed": tab,
        "note": "The tab is closed. Other tabs keep their ids.",
    }))
}

/// `navigate`: send a tab somewhere and wait for it to arrive.
async fn navigate(state: &AppState, params: &Value) -> Result<Value, String> {
    let tab = tab_arg(params)?;
    let url = params
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .ok_or("Pass the address to open in `url`.")?;
    cdp_call(
        state,
        &tab,
        "Page.navigate",
        json!({ "url": url }),
        Op::Navigate.budget(),
    )
    .await?;
    settle(state, &tab).await
}

/// How `wait_for_text` polls inside the page. The helper is installed by
/// `eval_expression`, so this sees the same composed text as `__hook.text()`
/// (shadow roots, slots and top-layer dialogs). It resolves with the match or
/// timeout in one protocol call instead of a round trip every poll.
const WAIT_TEXT_JS: &str = r#"
var source = __SOURCE__;
var isRegex = __IS_REGEX__;
var gone = __GONE__;
var timeout = __TIMEOUT__;
var pattern = null;
if (isRegex) {
  try {
    pattern = new RegExp(source, 'i');
  } catch (error) {
    return { ok: false, error: 'That regex is not valid in the browser: ' + error.message };
  }
}
function matchIn(hay) {
  if (!isRegex) {
    var needle = source.toLowerCase();
    var at = hay.toLowerCase().indexOf(needle);
    if (at < 0) return null;
    var end = at + needle.length;
    return {
      text: hay.slice(at, end),
      offset: at,
      snippet: hay.slice(Math.max(0, at - 100), Math.min(hay.length, end + 100)).replace(/\s+/g, ' ').trim()
    };
  }
  var match = pattern.exec(hay);
  if (!match) return null;
  var start = match.index;
  var finish = start + match[0].length;
  return {
    text: match[0],
    offset: start,
    snippet: hay.slice(Math.max(0, start - 100), Math.min(hay.length, finish + 100)).replace(/\s+/g, ' ').trim()
  };
}
var started = Date.now();
var lastText = '';
var lastMatch = null;
while (Date.now() - started <= timeout) {
  lastText = __hook.text(document.body);
  lastMatch = matchIn(lastText);
  if (gone ? !lastMatch : !!lastMatch) {
    return {
      ok: true,
      gone: gone,
      matched: !!lastMatch,
      waited_ms: Date.now() - started,
      url: location.href,
      title: document.title,
      text: lastMatch ? lastMatch.text : null,
      offset: lastMatch ? lastMatch.offset : null,
      snippet: lastMatch ? lastMatch.snippet : ''
    };
  }
  await __hook.sleep(100);
}
var current = lastMatch ? lastMatch.snippet : lastText.slice(0, 320).replace(/\s+/g, ' ').trim();
return {
  ok: false,
  timed_out: true,
  waited_ms: Date.now() - started,
  error: 'Waited ' + timeout + 'ms for ' + (isRegex ? 'regex /' + source + '/i' : 'text ' + JSON.stringify(source)) +
    (gone ? ' to disappear' : ' to appear') + '. The page at ' + location.href +
    ' shows: ' + JSON.stringify(current || '(no visible text)')
};
"#;

fn wait_expression(source: &str, is_regex: bool, gone: bool, timeout_ms: u64) -> String {
    WAIT_TEXT_JS
        .replace("__SOURCE__", &serde_json::to_string(source).unwrap_or_default())
        .replace("__IS_REGEX__", if is_regex { "true" } else { "false" })
        .replace("__GONE__", if gone { "true" } else { "false" })
        .replace("__TIMEOUT__", &timeout_ms.to_string())
}

/// `wait_for_text`: stand on the page until literal text or a regex is visible
/// (or, with `gone`, until it disappears). The wait lives in one script in the
/// page, so a slow SPA does not cost a protocol attach on every poll.
async fn wait_text(state: &AppState, params: &Value) -> Result<Value, String> {
    let tab = tab_arg(params)?;
    let text = params
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty());
    let regex = params
        .get("regex")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|regex| !regex.is_empty());
    let (source, is_regex) = match (text, regex) {
        (Some(text), None) => (text, false),
        (None, Some(regex)) => (regex, true),
        (Some(_), Some(_)) => {
            return Err("Pass either `text` or `regex` to wait_for_text, not both.".to_string())
        }
        (None, None) => {
            return Err("Say what to wait for: pass `text` or `regex`.".to_string())
        }
    };
    let gone = params
        .get("gone")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let timeout_ms = params
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .unwrap_or(WAIT_DEFAULT_MS)
        .clamp(50, WAIT_MAX_MS);
    let answer = cdp_call(
        state,
        &tab,
        "Runtime.evaluate",
        json!({
            "expression": eval_expression(&wait_expression(source, is_regex, gone, timeout_ms)),
            "awaitPromise": true,
            "returnByValue": true,
            "timeout": timeout_ms + 5_000,
        }),
        Op::Wait.budget(),
    )
    .await?;
    let shaped = shape_eval(answer)?;
    let value = shaped.get("value").cloned().unwrap_or(Value::Null);
    if value.get("ok").and_then(Value::as_bool) == Some(true) {
        return Ok(value);
    }
    let error = value
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("The wait finished without an answer.");
    Err(error.to_string())
}

/// `screenshot_tab`: what a tab looks like right now, as a PNG a picture is
/// made from (the caller saves it into the conversation — `run_tool` does, the
/// same way it saves `look_at_picture`'s).
///
/// `tab` is required: there is no implicit active tab, so the caller names the
/// tab id from `browser.tabs`. The answer carries the base64 PNG under
/// `data`; the relay adds it up and the receiver decodes it. A picture is
/// capped by the browser's own body limit (8 MB) which a viewport PNG is far
/// below.
async fn screenshot(state: &AppState, params: &Value) -> Result<Value, String> {
    let tab = tab_arg(params)?;
    let listed = state.browser.ask(json!({ "op": "tabs" })).await?;
    if listed.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(say(&listed, "The browser could not list its tabs."));
    }
    let rows: Vec<Value> = listed
        .get("tabs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let row = rows
        .iter()
        .find(|row| row.get("id").and_then(Value::as_str) == Some(tab.as_str()))
        .ok_or_else(|| {
            format!("Tab {tab} is not open; it may have been closed. Call browser.tabs for a current tab id.")
        })?;
    if row.get("hidden").and_then(Value::as_bool) == Some(true) {
        return Err(format!(
            "Tab {tab} is hidden and has no visible surface to capture. Show it with browser.show first, or use browser.read or browser.run for its content."
        ));
    }
    let answer = cdp_call(
        state,
        &tab,
        "Page.captureScreenshot",
        json!({ "format": "png" }),
        Op::Screenshot.budget(),
    )
    .await?;
    let data = answer
        .get("data")
        .and_then(Value::as_str)
        .filter(|data| !data.is_empty())
        .ok_or("The browser returned no screenshot.")?;
    Ok(json!({
        "tab": tab,
        "title": row.get("title").cloned().unwrap_or(Value::Null),
        "url": row.get("url").cloned().unwrap_or(Value::Null),
        "mime": "image/png",
        "data": data,
    }))
}

/// Waits for a tab to finish loading and answers where it landed.
///
/// A navigation destroys the page's execution context, so a probe that fails is a
/// step of the loop and not an error.
async fn settle(state: &AppState, tab: &str) -> Result<Value, String> {
    let deadline = Instant::now() + SETTLE_WAIT;
    let mut last = json!({});
    loop {
        match probe(state, tab).await {
            Ok(value) => {
                if value.get("ready").and_then(Value::as_str) == Some("complete") {
                    return Ok(value);
                }
                last = value;
            }
            // A JavaScript dialog freezes the page, so a probe that reports one
            // is the answer: say which dialog blocks the tab instead of waiting
            // out the settle budget and calling it "still loading".
            Err(error) if error.contains("JavaScript dialog") => return Err(error),
            Err(_) => {}
        }
        if Instant::now() >= deadline {
            let mut answer = last;
            if let Some(object) = answer.as_object_mut() {
                object.insert(
                    "note".into(),
                    json!(
                        "Still loading after a few seconds. run_js with __hook.waitFor('sel:…') is how to wait for the rest."
                    ),
                );
            }
            return Ok(answer);
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// One plain protocol question about the page: where it is, and whether it is
/// ready. No helpers are installed and no promise is awaited, so this still
/// answers while a document is being replaced.
async fn probe(state: &AppState, tab: &str) -> Result<Value, String> {
    let answer = cdp_call(
        state,
        tab,
        "Runtime.evaluate",
        json!({
            "expression": "({ ready: document.readyState, url: location.href, title: document.title })",
            "returnByValue": true,
        }),
        // Short on purpose: a probe that hangs must not eat the settle budget.
        Duration::from_secs(5),
    )
    .await?;
    if answer.get("exceptionDetails").is_some() {
        return Err("That page could not be read yet.".to_string());
    }
    Ok(answer
        .get("result")
        .and_then(|remote| remote.get("value"))
        .cloned()
        .unwrap_or_else(|| json!({})))
}

/// One protocol command through the queue, answered with its `result` object.
async fn cdp_call(
    state: &AppState,
    tab: &str,
    method: &str,
    params: Value,
    wait: Duration,
) -> Result<Value, String> {
    let answer = state
        .browser
        .ask_with(
            json!({ "op": "cdp", "tab": tab, "method": method, "params": params }),
            wait,
        )
        .await?;
    if answer.get("ok").and_then(Value::as_bool) != Some(true) {
        return Err(say(&answer, "The browser could not run that request."));
    }
    Ok(answer.get("result").cloned().unwrap_or_else(|| json!({})))
}

/// What a script's answer looks like to the model.
fn shape_eval(answer: Value) -> Result<Value, String> {
    if let Some(exception) = answer.get("exceptionDetails") {
        return Err(describe_exception(exception));
    }
    let remote = answer.get("result").cloned().unwrap_or_else(|| json!({}));
    let kind = remote
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_string();
    let value = match remote.get("value") {
        Some(value) => value.clone(),
        // A node, a function or a promise has no JSON value: the protocol sends
        // a one-line description instead, which is the useful half.
        None => remote
            .get("description")
            .or_else(|| remote.get("unserializableValue"))
            .cloned()
            .unwrap_or(Value::Null),
    };
    Ok(json!({ "type": kind, "value": capped(value) }))
}

/// A thrown script is an error the model can fix, not a failed tool call with no
/// explanation.
fn describe_exception(details: &Value) -> String {
    let text = details
        .get("exception")
        .and_then(|exception| exception.get("description"))
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .or_else(|| details.get("text").and_then(Value::as_str))
        .map(str::to_string);
    match text {
        Some(text) => text,
        None => "The script threw and the page gave no reason. A navigation, or a syntax error, ends a call like this.".to_string(),
    }
}

/// What a protocol result looks like to the model.
///
/// A screenshot or a PDF arrives as a base64 string of megabytes. Handing the
/// model the first 60,000 characters of it is worse than saying no: it cannot
/// look at the picture and cannot do anything with half of one. The field is
/// dropped and the answer says so, which is a sentence it can act on.
fn shape_cdp(mut result: Value) -> Value {
    let mut omitted = None;
    if let Some(object) = result.as_object() {
        for key in ["data", "screenshot"] {
            if let Some(text) = object.get(key).and_then(Value::as_str) {
                let characters = text.chars().count();
                if characters > MAX_RESULT_CHARS {
                    omitted = Some(characters);
                }
            }
        }
    }
    if let Some(characters) = omitted {
        if let Some(object) = result.as_object_mut() {
            object.remove("data");
            object.remove("screenshot");
            object.insert(
                "omitted".into(),
                json!({
                    "base64_characters": characters,
                    "note": "A picture or a document, which one answer cannot carry. Capture a smaller region, or read the page with run_js instead.",
                }),
            );
        }
    }
    result
}

/// A script can return a document. The model reads a bounded answer, because the
/// rest of it is a file, not a message.
fn capped(value: Value) -> Value {
    let text = value.to_string();
    let characters = text.chars().count();
    if characters <= MAX_RESULT_CHARS {
        return value;
    }
    let preview: String = text.chars().take(MAX_RESULT_CHARS).collect();
    json!({
        "truncated": true,
        "characters": characters,
        "preview": preview,
        "note": "The value was larger than one answer. Return less from the script, or narrow the query.",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page() -> Value {
        json!({
            "ok": true,
            "title": "Pricing — Example",
            "url": "https://example.com/pricing",
            "text": "Intro line.\n\nPro plan costs 20 dollars a month.\n\nEnterprise is custom.\n",
            "headings": [{ "level": 2, "text": "Pro" }],
            "truncated": false,
        })
    }

    #[test]
    fn a_tab_row_carries_its_short_stable_id() {
        let row = tab_row(&json!({
            "id": "t3", "title": "Pricing", "url": "https://example.com", "active": true,
        }));
        assert_eq!(row["id"], "t3");
        assert_eq!(row["title"], "Pricing");
        assert_eq!(row["hidden"], false);
        assert!(row.get("tab").is_none());

        let hidden = tab_row(&json!({
            "id": "t7", "title": "", "url": "", "active": false, "hidden": true,
        }));
        assert_eq!(hidden["id"], "t7");
        assert_eq!(hidden["hidden"], true);
        assert_eq!(hidden["active"], false);
    }

    #[test]
    fn a_read_is_a_slice_with_the_way_onward() {
        let answer = slice_answer(&page(), "t2", &json!({ "offset": 0, "limit": 10 }));
        assert_eq!(answer["tab"], "t2");
        assert_eq!(answer["text"], "Intro line");
        assert_eq!(answer["total"], 71);
        assert_eq!(answer["next"], 10);
        assert_eq!(answer["title"], "Pricing — Example");

        let middle = slice_answer(&page(), "t2", &json!({ "offset": 60, "limit": 50 }));
        assert_eq!(middle["length"], 11);
        assert_eq!(middle["next"], Value::Null);
    }

    #[test]
    fn a_read_past_the_end_is_empty_rather_than_an_error() {
        let answer = slice_answer(&page(), "t1", &json!({ "offset": 9999 }));
        assert_eq!(answer["text"], "");
        assert_eq!(answer["offset"], 71);
    }

    #[test]
    fn find_returns_offsets_and_a_snippet_around_each_hit() {
        let text = page()["text"].as_str().unwrap().to_string();
        let answer = find_answer(&page(), "t1", &text, "pro", false).unwrap();
        assert_eq!(answer["total"], 1);
        assert_eq!(answer["hits"][0]["offset"], 13);
        assert!(answer["hits"][0]["text"].as_str().unwrap().contains("Pro plan"));

        let none = find_answer(&page(), "t1", &text, "zebra", false).unwrap();
        assert_eq!(none["total"], 0);
        assert!(none["message"].as_str().unwrap().contains("No match"));
    }

    #[test]
    fn find_can_be_a_pattern() {
        let text = page()["text"].as_str().unwrap().to_string();
        let answer = find_answer(&page(), "t1", &text, r"\d+ dollars", true).unwrap();
        assert_eq!(answer["total"], 1);
        assert_eq!(answer["regex"], true);

        let bad = find_answer(&page(), "t1", &text, "([", true);
        assert!(bad.is_err());
    }

    #[test]
    fn a_task_carries_an_id_and_comes_back_to_its_caller() {
        let tasks = BrowserTasks::new();
        assert!(!tasks.attached());

        // A poll is the heartbeat even when there is nothing to do: an idle
        // browser is how a tool knows one is there before it asks for a page.
        assert!(tasks.next().is_none());
        assert!(tasks.attached());
    }

    #[test]
    fn op_names_are_the_tool_names_and_the_relay_methods() {
        assert_eq!(Op::parse("list_tabs"), Some(Op::Tabs));
        assert_eq!(Op::parse("browser.read"), Some(Op::Read));
        assert_eq!(Op::parse("find_in_page"), Some(Op::Find));
        assert_eq!(Op::parse("run_js"), Some(Op::Eval));
        assert_eq!(Op::parse("browser_fill"), Some(Op::Fill));
        assert_eq!(Op::parse("browser.fill"), Some(Op::Fill));
        assert_eq!(Op::parse("browser_type"), Some(Op::Type));
        assert_eq!(Op::parse("browser.type"), Some(Op::Type));
        assert_eq!(Op::parse("browser_upload"), Some(Op::Upload));
        assert_eq!(Op::parse("browser.upload"), Some(Op::Upload));
        assert_eq!(Op::parse("browser.cdp"), Some(Op::Cdp));
        assert_eq!(Op::parse("wait_for_text"), Some(Op::Wait));
        assert_eq!(Op::parse("browser.waitForText"), Some(Op::Wait));
        assert_eq!(Op::parse("open_tab"), Some(Op::OpenTab));
        assert_eq!(Op::parse("show_tab"), Some(Op::ShowTab));
        assert_eq!(Op::parse("browser.show"), Some(Op::ShowTab));
        assert_eq!(Op::parse("browser.navigate"), Some(Op::Navigate));
        assert_eq!(Op::parse("browser.screenshot"), Some(Op::Screenshot));
        assert_eq!(Op::parse("screenshot_tab"), Some(Op::Screenshot));
        assert_eq!(Op::parse("start_coding_agent"), None);
    }

    #[test]
    fn every_op_has_one_relay_name_and_the_relay_name_parses_back() {
        for op in [
            Op::Tabs,
            Op::Read,
            Op::Find,
            Op::Eval,
            Op::Fill,
            Op::Type,
            Op::Upload,
            Op::Cdp,
            Op::OpenTab,
            Op::CloseTab,
            Op::ShowTab,
            Op::FocusTab,
            Op::Navigate,
            Op::Wait,
            Op::Screenshot,
        ] {
            assert_eq!(Op::parse(op.method()), Some(op));
        }
    }

    #[test]
    fn a_just_opened_tab_is_the_selected_one_at_the_address_it_was_given() {
        assert!(same_page("https://example.com/pricing", "https://example.com/pricing"));
        assert!(same_page("https://example.com/pricing#top", "https://example.com/pricing"));
        // Still starting: the address is not committed yet, and the tab is the
        // selected one either way.
        assert!(same_page("", "https://example.com"));
        assert!(same_page("about:blank", "https://example.com"));
        assert!(same_page("about:blank", ""));
        // Somebody else's page is not it.
        assert!(!same_page("https://other.example", "https://example.com"));
        assert!(!same_page("https://example.com", "https://example.com/pricing"));
    }

    #[test]
    fn a_script_is_wrapped_with_the_runtime_and_stays_awaitable() {
        let expression = eval_expression("return await __hook.text('h1');");
        assert!(expression.contains("return await __hook.text('h1');"));
        assert!(expression.contains("globalThis.__hook"));
        assert!(expression.contains("async ()"));
        // The whole runtime travels with the call, so a page that just
        // navigated has the helpers the moment the first script runs.
        assert!(expression.contains(AGENT_RUNTIME));
        assert!(AGENT_RUNTIME.contains("snapshot"));
    }

    #[test]
    fn the_runtime_declares_the_version_this_file_checks() {
        // The wrapper installs the helpers only when the document's copy is a
        // different version; a marker that drifts would either reinstall on
        // every call or never upgrade an old copy.
        assert!(AGENT_RUNTIME.contains(&format!("version: {RUNTIME_VERSION},")));
    }

    #[test]
    fn a_script_answer_is_its_value_and_its_type() {
        let shaped = shape_eval(json!({
            "result": { "type": "object", "value": { "price": 20 } }
        }))
        .unwrap();
        assert_eq!(shaped["type"], "object");
        assert_eq!(shaped["value"]["price"], 20);

        // `undefined` has no value and no description: it is not an error.
        let shaped = shape_eval(json!({ "result": { "type": "undefined" } })).unwrap();
        assert_eq!(shaped["type"], "undefined");
        assert_eq!(shaped["value"], Value::Null);

        // A node is described, never serialized.
        let shaped = shape_eval(json!({
            "result": { "type": "object", "subtype": "node", "description": "h1.title" }
        }))
        .unwrap();
        assert_eq!(shaped["value"], "h1.title");
    }

    #[test]
    fn a_thrown_script_is_the_page_s_own_sentence() {
        let error = shape_eval(json!({
            "result": { "type": "object" },
            "exceptionDetails": {
                "text": "Uncaught",
                "exception": { "description": "TypeError: x is null\n    at <anonymous>:1:1" }
            }
        }))
        .unwrap_err();
        assert!(error.contains("TypeError: x is null"));
    }

    #[test]
    fn a_big_answer_becomes_a_preview_that_says_so() {
        let big = Value::String("x".repeat(MAX_RESULT_CHARS));
        let capped_value = capped(big);
        // A JSON string of N characters is N + 2 with its quotes.
        assert_eq!(capped_value["truncated"], true);
        assert_eq!(capped_value["characters"], MAX_RESULT_CHARS + 2);
        assert_eq!(
            capped_value["preview"].as_str().unwrap().chars().count(),
            MAX_RESULT_CHARS
        );

        // Small values are handed through untouched.
        assert_eq!(capped(json!({ "a": 1 })), json!({ "a": 1 }));
    }

    #[test]
    fn a_picture_arrives_as_a_sentence_and_not_as_base64() {
        let big = "A".repeat(MAX_RESULT_CHARS + 1);
        let shaped = shape_cdp(json!({ "data": big }));
        assert!(shaped.get("data").is_none());
        assert_eq!(shaped["omitted"]["base64_characters"], MAX_RESULT_CHARS + 1);

        // Everything else is handed through exactly as the protocol sent it.
        let small = shape_cdp(json!({ "result": { "value": 3 } }));
        assert_eq!(small, json!({ "result": { "value": 3 } }));
    }

    #[test]
    fn a_long_script_is_wrapped_without_a_character_cap() {
        let code = "return 1;\n".repeat(2_000);
        assert!(code.chars().count() >= 20_000);
        let expression = eval_expression(&code);
        assert!(expression.contains(&code));
    }

    #[test]
    fn a_fill_expression_carries_the_full_long_text_and_target_mode() {
        let text = "description ".repeat(1_500);
        let expression = fill_expression("e7", &text, &json!({ "refOnly": true }));
        assert!(expression.contains("return __hook.fill(\"e7\","));
        assert!(expression.contains("\"refOnly\":true"));
        assert!(expression.contains(&"description ".repeat(1_500)));
        assert!(expression.contains("globalThis.__hook"));
    }

    #[test]
    fn a_type_expression_carries_the_text_and_target_mode() {
        let text = "typed ".repeat(1_500);
        let expression = type_expression("#compose", &text, &json!({ "selectorOnly": true }));
        assert!(expression.contains("return __hook.type(\"#compose\","));
        assert!(expression.contains("\"selectorOnly\":true"));
        assert!(expression.contains(&"typed ".repeat(1_500)));
        // type is its own engine, never an alias of fill.
        assert!(!expression.contains("__hook.fill("));
    }

    #[test]
    fn a_tab_row_carries_the_dialog_that_blocks_it() {
        let row = tab_row(&json!({
            "id": "t4", "title": "Compose", "url": "https://mail.example", "active": true,
            "dialog": { "kind": "beforeunload", "message": "Reload site?" },
        }));
        assert_eq!(row["dialog"]["kind"], "beforeunload");
        assert_eq!(row["dialog"]["message"], "Reload site?");

        let plain = tab_row(&json!({ "id": "t5", "title": "", "url": "", "active": false }));
        assert!(plain.get("dialog").is_none());
    }

    #[test]
    fn an_unanswered_call_says_what_to_check_instead_of_a_frozen_window() {
        let message = unanswered(Duration::from_secs(20));
        assert!(message.contains("did not answer"));
        assert!(message.contains("JavaScript dialog"));
        assert!(message.contains("browser.cdp Page.handleJavaScriptDialog"));
        assert!(!message.contains("frozen"));
    }

    #[test]
    fn a_wait_script_carries_the_condition_mode_and_timeout() {
        let js = wait_expression("Ready \"now\"", true, true, 2500);
        assert!(js.contains("var source = \"Ready \\\"now\\\"\";"), "{js}");
        assert!(js.contains("var isRegex = true;"));
        assert!(js.contains("var gone = true;"));
        assert!(js.contains("var timeout = 2500;"));
        assert!(js.contains("__hook.text(document.body)"));
    }

    #[test]
    fn a_tab_is_named_by_its_stable_short_id() {
        assert_eq!(tab_arg(&json!({ "tab": "t3" })).unwrap(), "t3");
        assert_eq!(tab_arg(&json!({ "tab": "  t12  " })).unwrap(), "t12");
        // An old ordinal number, an empty id and a missing one are refused.
        assert!(tab_arg(&json!({ "tab": 2 })).is_err());
        assert!(tab_arg(&json!({ "tab": "" })).is_err());
        assert!(tab_arg(&json!({})).is_err());
    }

    #[tokio::test]
    async fn an_ask_is_answered_by_the_next_poll() {
        let tasks = std::sync::Arc::new(BrowserTasks::new());
        let asked = tasks.clone();
        let waiting = tokio::spawn(async move { asked.ask(json!({ "op": "tabs" })).await });

        let mut task = None;
        for _ in 0..50 {
            if let Some(found) = tasks.next() {
                task = Some(found);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let task = task.expect("the task reached the queue");
        let id = task["id"].as_str().unwrap().to_string();
        assert_eq!(task["op"], "tabs");
        tasks.answer(&id, json!({ "ok": true, "tabs": [] }));
        assert_eq!(waiting.await.unwrap().unwrap()["ok"], true);
    }
    /// End-to-end over a real Hook Browser build: starts a browser host in
    /// this process, launches Chrome against its channel, and exercises the
    /// Rust wrappers plus the C++/JS implementations through perform.
    ///
    /// Ignored by default because it needs a built browser. Point
    /// HOOK_BROWSER_BIN at it, or build out/Dev on Windows, and run:
    ///   cargo test -p hook-core real_browser_tools -- --ignored --nocapture
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "needs a built Hook Browser (set HOOK_BROWSER_BIN)"]
    async fn real_browser_tools_through_perform_end_to_end() {
        use std::io::{Read, Write};
        use std::net::{TcpListener, TcpStream};
        use std::process::Command;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        use std::time::Duration;
        use futures_util::FutureExt;

        let chrome = std::env::var("HOOK_BROWSER_BIN").unwrap_or_else(|_| {
            r"C:\Dev\cr\src\out\Dev\chrome.exe".to_string()
        });
        if !std::path::Path::new(&chrome).exists() {
            eprintln!("skipping: no Hook Browser build at {chrome}");
            return;
        }

        let html = r#"<!doctype html><meta charset="utf-8"><title>Rust probe</title>
<input id="plain">
<div id="editor" contenteditable="true"></div>
<input id="file" type="file" accept=".txt" multiple>
<p id="late"></p><p id="second"></p>
<script>
setTimeout(function () { document.getElementById('late').textContent = 'Ready later'; }, 250);
setTimeout(function () {
  document.getElementById('late').textContent = '';
  document.getElementById('second').textContent = 'Changed later';
}, 800);
</script>"#;
        let fixture = TcpListener::bind("127.0.0.1:0").unwrap();
        let fixture_addr = fixture.local_addr().unwrap();
        fixture.set_nonblocking(true).unwrap();
        let stop_fixture = Arc::new(AtomicBool::new(false));
        let stop_fixture_thread = stop_fixture.clone();
        let fixture_thread = std::thread::spawn(move || {
            while !stop_fixture_thread.load(Ordering::Relaxed) {
                match fixture.accept() {
                    Ok((mut stream, _)) => {
                        let mut buffer = [0u8; 2048];
                        let _ = stream.read(&mut buffer);
                        let response = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            html.len(),
                            html
                        );
                        let _ = stream.write_all(response.as_bytes());
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir()
            .join(format!("hook-core-e2e-{}-{stamp}", std::process::id()));
        let shared = root.join(".hook");
        let data = root.join("data");
        let profile = root.join("profile");
        std::fs::create_dir_all(&shared).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&profile).unwrap();
        let old_shared = std::env::var_os("HOOK_SHARED_DIR");
        std::env::set_var("HOOK_SHARED_DIR", &shared);
        // The channel's browser-task routes are gated on a signed-in session.
        // A local fake session lets the test drive the real host without a
        // network account; the browser page is forced signed-in too.
        std::fs::write(
            shared.join("account.json"),
            r#"{"version":1,"session":{"token":"test-token","email":"test@example.com","name":"Test","subject":"test-subject","signedInAt":0}}"#,
        )
        .unwrap();

        let state = crate::boot::start(crate::boot::StartOptions {
            data_dir: data.clone(),
            resource_dir: None,
            product: crate::Product::Browser,
            capabilities: crate::Capabilities::browser(),
            events: Arc::new(crate::NoopSink),
            version: "test",
        })
        .expect("the browser host starts");
        // The background sync check would revoke this fake token against the
        // real account service; keep a copy and restore it while the test runs.
        let saved_session = state.auth.session();

        let debug_port = {
            let probe = TcpListener::bind("127.0.0.1:0").unwrap();
            probe.local_addr().unwrap().port()
        };
        let mut child = Command::new(&chrome)
            .args([
                format!("--user-data-dir={}", profile.display()),
                "--no-default-browser-check".into(),
                "--disable-breakpad".into(),
                "--disable-backgrounding-occluded-windows".into(),
                "--disable-renderer-backgrounding".into(),
                "--disable-features=CalculateNativeWinOcclusion".into(),
                format!("--remote-debugging-port={debug_port}"),
                "--hook-no-host".into(),
                "--hook-signin-state=in".into(),
                "chrome://hook/".into(),
            ])
            .env("HOOK_SHARED_DIR", &shared)
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("Chrome starts");

        let mut ready = false;
        for _ in 0..100 {
            if TcpStream::connect(("127.0.0.1", debug_port)).is_ok() {
                ready = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(ready, "Chrome's debugging port never opened");
        let new_tab_url =
            format!("http://127.0.0.1:{debug_port}/json/new?chrome://hook/");
        let mut attached = false;
        for attempt in 0..250 {
            if state.auth.token().is_none() {
                if let Some(session) = &saved_session {
                    let _ = state.auth.save_session(session);
                }
            }
            if state.browser.attached() {
                attached = true;
                break;
            }
            // Open the signed-in Hook page as soon as DevTools answers. curl
            // waits for the response and is present on every supported CI.
            if attempt % 10 == 0 {
                let _ = Command::new("curl")
                    .args(["-s", "-X", "PUT", &new_tab_url])
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status();
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if !attached {
            let _ = child.kill();
            #[cfg(windows)]
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &child.id().to_string()])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
            stop_fixture.store(true, Ordering::Relaxed);
            let _ = fixture_thread.join();
            crate::shutdown(&state);
            let _ = std::fs::remove_dir_all(&root);
            panic!("the browser never polled the host channel");
        }

        let outcome = std::panic::AssertUnwindSafe(async {
            let fixture_url = format!("http://127.0.0.1:{}/", fixture_addr.port());
            let listed = perform(&state, Op::Tabs, &json!({})).await?;
            let source = listed["tabs"][0]["id"]
                .as_str()
                .expect("a listed tab has an id")
                .to_string();

            let opened = perform(
                &state,
                Op::OpenTab,
                &json!({ "tab": source, "url": fixture_url }),
            )
            .await?;
            assert_eq!(opened["url"], fixture_url, "open returns the final URL");
            assert_eq!(opened["title"], "Rust probe");
            let tab = opened["tab"].as_str().expect("opened tab id").to_string();
            assert_eq!(opened["hidden"], false);

            let appeared = perform(
                &state,
                Op::Wait,
                &json!({ "tab": tab, "text": "Ready later", "timeout_ms": 3000 }),
            )
            .await?;
            assert_eq!(appeared["ok"], true);
            assert!(appeared["snippet"].as_str().unwrap().contains("Ready later"));
            assert!(appeared["offset"].as_u64().is_some());

            let gone = perform(
                &state,
                Op::Wait,
                &json!({ "tab": tab, "text": "Ready later", "gone": true, "timeout_ms": 3000 }),
            )
            .await?;
            assert_eq!(gone["gone"], true);

            let regex = perform(
                &state,
                Op::Wait,
                &json!({ "tab": tab, "regex": "Changed", "timeout_ms": 3000 }),
            )
            .await?;
            assert_eq!(regex["matched"], true);

            let timed_out = perform(
                &state,
                Op::Wait,
                &json!({ "tab": tab, "text": "Never on this page", "timeout_ms": 150 }),
            )
            .await
            .unwrap_err();
            assert!(timed_out.contains("Waited 150ms"), "{timed_out}");
            assert!(timed_out.contains("shows:"), "{timed_out}");

            let long_text = "Long value ".repeat(1_300);
            let filled = perform(
                &state,
                Op::Fill,
                &json!({ "tab": tab, "selector": "#plain", "text": long_text }),
            )
            .await?;
            assert_eq!(filled["length"], long_text.chars().count());
            let mut long_script = " ".repeat(12_500);
            long_script.push_str("return document.querySelector('#plain').value.length;");
            let evaluated = perform(
                &state,
                Op::Eval,
                &json!({ "tab": tab, "code": long_script }),
            )
            .await?;
            assert_eq!(evaluated["value"], long_text.chars().count());

            // browser.type: per-character typing appends to what the field holds,
            // and fill on a contenteditable keeps a newline a real line break.
            let replaced = perform(
                &state,
                Op::Fill,
                &json!({ "tab": tab, "selector": "#plain", "text": "hello" }),
            )
            .await?;
            assert_eq!(replaced["value"], "hello");
            assert_eq!(replaced["matches"], true);
            let typed = perform(
                &state,
                Op::Type,
                &json!({ "tab": tab, "selector": "#plain", "text": " world" }),
            )
            .await?;
            assert_eq!(typed["value"], "hello world");
            assert_eq!(typed["matches"], true);
            assert_eq!(typed["typed"], 6);
            let editor = perform(
                &state,
                Op::Fill,
                &json!({ "tab": tab, "selector": "#editor", "text": "one\ntwo" }),
            )
            .await?;
            assert_eq!(editor["matches"], true);
            assert_eq!(editor["length"], 7);
            assert_eq!(editor["value"], "one\ntwo");

            let upload_path = root.join("upload.txt");
            std::fs::write(&upload_path, b"upload body").unwrap();
            let uploaded = perform(
                &state,
                Op::Upload,
                &json!({
                    "tab": tab,
                    "selector": "#file",
                    "files": [upload_path.display().to_string()],
                }),
            )
            .await?;
            assert_eq!(uploaded["files"][0]["name"], "upload.txt");
            assert_eq!(uploaded["files"][0]["size"].as_f64(), Some(11.0));
            assert_eq!(uploaded["accept"], ".txt");
            assert_eq!(uploaded["multiple"], true);

            let before_hidden = perform(&state, Op::Tabs, &json!({})).await?;
            let active_before = before_hidden["tabs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["active"] == true)
                .and_then(|row| row["id"].as_str())
                .unwrap()
                .to_string();
            let hidden = perform(
                &state,
                Op::OpenTab,
                &json!({ "hidden": true, "url": format!("{fixture_url}?hidden=1") }),
            )
            .await?;
            assert_eq!(hidden["hidden"], true);
            assert_eq!(hidden["active"], false);
            let hidden_id = hidden["tab"].as_str().unwrap().to_string();
            let with_hidden = perform(&state, Op::Tabs, &json!({})).await?;
            let hidden_row = with_hidden["tabs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["id"] == hidden_id)
                .unwrap();
            assert_eq!(hidden_row["hidden"], true);
            assert_eq!(hidden_row["active"], false);
            let hidden_shot = perform(
                &state,
                Op::Screenshot,
                &json!({ "tab": hidden_id }),
            )
            .await
            .unwrap_err();
            assert!(hidden_shot.contains("hidden"), "{hidden_shot}");
            let active_after_hidden = with_hidden["tabs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["active"] == true)
                .and_then(|row| row["id"].as_str())
                .unwrap()
                .to_string();
            assert_eq!(active_after_hidden, active_before);

            let shown = perform(&state, Op::ShowTab, &json!({ "tab": hidden_id })).await?;
            assert_eq!(shown["id"], hidden_id);
            assert_eq!(shown["hidden"], false);
            let with_shown = perform(&state, Op::Tabs, &json!({})).await?;
            let shown_row = with_shown["tabs"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["id"] == hidden_id)
                .unwrap();
            assert_eq!(shown_row["hidden"], false);
            assert_eq!(shown_row["active"], true);

            let hidden_two = perform(
                &state,
                Op::OpenTab,
                &json!({ "hidden": true, "url": "about:blank" }),
            )
            .await?;
            let hidden_two_id = hidden_two["tab"].as_str().unwrap().to_string();
            let closed = perform(
                &state,
                Op::CloseTab,
                &json!({ "tab": hidden_two_id }),
            )
            .await?;
            assert_eq!(closed["closed"], hidden_two_id);
            let after_close = perform(&state, Op::Tabs, &json!({})).await?;
            assert!(!after_close["tabs"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["id"] == hidden_two_id));

            Ok::<Value, String>(json!({ "hidden": hidden_id }))
        })
        .catch_unwind()
        .await;

        let _ = child.kill();
        #[cfg(windows)]
        {
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &child.id().to_string()])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
        stop_fixture.store(true, Ordering::Relaxed);
        let _ = fixture_thread.join();
        crate::shutdown(&state);
        match old_shared {
            Some(value) => std::env::set_var("HOOK_SHARED_DIR", value),
            None => std::env::remove_var("HOOK_SHARED_DIR"),
        }
        let _ = std::fs::remove_dir_all(&root);
        match outcome {
            Ok(result) => {
                result.expect("browser integration checks pass");
            }
            Err(payload) => std::panic::resume_unwind(payload),
        }
    }

}