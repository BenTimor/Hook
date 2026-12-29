//! Sub-agents: the same engine, with a conversation of its own.
//!
//! A sub-agent is not a second kind of agent. It is an ordinary chat whose
//! `ChatMeta.agent` says who spawned it, what it was asked to do, and how it
//! ended. The parent calls `agents.spawn(...)` from inside `execute_code`; the
//! child runs its own turn, its messages sync like any other conversation, and
//! the tree in the sidebar draws it from the same `AgentSummary` the coding
//! agents used to publish.
//!
//! The manager here is deliberately small. It owns the live runs (so `wait` and
//! `stop` have something to talk to), appends the completion note to the
//! parent, and wakes the parent when it is idle. Everything durable is in the
//! store, so a restart can still list the tree; a child that was running when
//! the process died is marked failed by `recover`, the same way a broken turn
//! is.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use hook_code::HostError;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::events::EmitExt;
use crate::state::{lock, AppState};
use crate::store::{
    now_ms, truncate, Chat, ChatMeta, Message, SubAgentMeta, ToolCallRecord, DEFAULT_TITLE,
};

const RUNNING: &str = "running";
const DONE: &str = "done";
const FAILED: &str = "failed";
const STOPPED: &str = "stopped";

/// The result of one child turn, as `engine_turn` reports it.
#[derive(Debug, Clone)]
pub struct TurnResult {
    pub text: String,
    pub error: Option<String>,
    pub stopped: bool,
}

impl TurnResult {
    pub fn done(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            error: None,
            stopped: false,
        }
    }

    pub fn failed(error: impl Into<String>) -> Self {
        Self {
            text: String::new(),
            error: Some(error.into()),
            stopped: false,
        }
    }

    pub fn stopped() -> Self {
        Self {
            text: String::new(),
            error: None,
            stopped: true,
        }
    }
}

#[derive(Default)]
struct ChildState {
    done: bool,
    summary: Option<String>,
    error: Option<String>,
    stopped: bool,
}

struct Child {
    state: Mutex<ChildState>,
    settled: Condvar,
}

impl Child {
    fn new() -> Self {
        Self {
            state: Mutex::new(ChildState::default()),
            settled: Condvar::new(),
        }
    }

    fn settle(&self, summary: Option<String>, error: Option<String>, stopped: bool) {
        let mut state = lock(&self.state);
        if state.done {
            return;
        }
        state.done = true;
        state.summary = summary;
        state.error = error;
        state.stopped = stopped;
        self.settled.notify_all();
    }

    fn wait(&self, timeout: Duration) -> Option<ChildState> {
        let state = lock(&self.state);
        let (state, _) = self
            .settled
            .wait_timeout_while(state, timeout, |state| !state.done)
            .unwrap_or_else(|error| error.into_inner());
        if state.done {
            Some(ChildState {
                done: true,
                summary: state.summary.clone(),
                error: state.error.clone(),
                stopped: state.stopped,
            })
        } else {
            None
        }
    }
}

/// A child that finished while its parent's turn was still running: the note
/// is in the parent's chat already. The note's id lets the wake be dropped
/// when a fold put that note into a summary before the wake got its turn.
struct Wake {
    child: String,
    note: String,
}

/// The live children of this process, and the parents waiting for a note.
#[derive(Default)]
pub struct SubAgentManager {
    children: Mutex<HashMap<String, Arc<Child>>>,
    /// Serializes a spawn's capacity check and its insert. Held only across
    /// synchronous store work, never across an await.
    slots: Mutex<()>,
    /// A parent with a finished child whose turn was still running. The note is
    /// in the store already; this is the child and the note that should wake it.
    wakes: Mutex<HashMap<String, Vec<Wake>>>,
}

#[derive(Debug, Deserialize)]
struct SpawnArgs {
    task: String,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    title: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SendArgs {
    id: String,
    message: String,
}

#[derive(Debug, Deserialize)]
struct WaitArgs {
    id: String,
    #[serde(default)]
    timeout: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct StopArgs {
    id: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanStep {
    pub title: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
}

/// The UI-facing shape of a sub-agent. It keeps the field names the coding-agent
/// tree and inspector already draw, so phase 5 is a change of source, not a
/// second renderer.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub chat_id: String,
    pub project: String,
    pub project_path: String,
    pub title: String,
    pub task: String,
    pub session_id: String,
    pub state: String,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    pub steps: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_step: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub plan: Vec<PlanStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_title: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub direct: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub device_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub device_name: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSummary {
    pub id: String,
    pub chat_id: String,
    pub title: String,
    pub project: String,
    pub state: String,
    pub steps: u32,
    pub plan: Vec<PlanStep>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_title: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub waiting: bool,
    pub direct: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub device_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub device_name: String,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub working: usize,
    pub live: usize,
    pub agents: Vec<AgentSummary>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptItem {
    pub id: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTranscript {
    pub id: String,
    pub title: String,
    pub project: String,
    pub state: String,
    pub live: bool,
    pub items: Vec<TranscriptItem>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

const MAX_TRANSCRIPT_ITEMS: usize = 600;
const MAX_TRANSCRIPT_TEXT: usize = 12_000;
const MAX_TRANSCRIPT_OUTPUT: usize = 16_000;
const MAX_SUMMARY: usize = 4_000;


/// One `agents.*` call from inside a script.
pub fn call(
    state: &Arc<AppState>,
    parent: &str,
    path: &str,
    args: &Value,
    user_initiated: bool,
    parent_owned: bool,
) -> Result<Value, HostError> {
    match path {
        "agents.spawn" => {
            if !user_initiated {
                return Err(HostError::denied(
                    "Sub-agents start because the user asked for work. Report this update, or wait for their next message.",
                ));
            }
            let args: SpawnArgs = serde_json::from_value(args.clone())
                .map_err(|error| HostError::failed(format!("The spawn arguments are invalid: {error}")))?;
            spawn(state, parent, args, parent_owned)
                .map(|info| serde_json::to_value(info).unwrap_or(Value::Null))
                .map_err(|error| HostError::failed(error).at(path))
        }
        "agents.list" => {
            let agents: Vec<AgentSummary> = state
                .store
                .list()
                .unwrap_or_default()
                .iter()
                .filter(|meta| meta.agent.as_ref().is_some_and(|agent| agent.parent == parent))
                .filter_map(|meta| summary(state, meta))
                .collect();
            Ok(json!(agents))
        }
        "agents.send" => {
            if !user_initiated {
                return Err(HostError::denied(
                    "Sub-agents are steered because the user asked. Report this update, or wait for their next message.",
                ));
            }
            let args: SendArgs = serde_json::from_value(args.clone())
                .map_err(|error| HostError::failed(format!("The send arguments are invalid: {error}")))?;
            send(state, parent, &args.id, &args.message)
                .map(|summary| serde_json::to_value(summary).unwrap_or(Value::Null))
                .map_err(|error| HostError::failed(error).at(path))
        }
        "agents.wait" => {
            let args: WaitArgs = serde_json::from_value(args.clone())
                .map_err(|error| HostError::failed(format!("The wait arguments are invalid: {error}")))?;
            wait(state, parent, &args.id, args.timeout)
                .map_err(|error| HostError::failed(error).at(path))
        }
        "agents.stop" => {
            let args: StopArgs = serde_json::from_value(args.clone())
                .map_err(|error| HostError::failed(format!("The stop arguments are invalid: {error}")))?;
            stop_owned(state, parent, &args.id)
                .map(|_| json!({ "stopped": true, "id": args.id }))
                .map_err(|error| HostError::failed(error).at(path))
        }
        _ => Err(HostError::unavailable(format!(
            "`{path}` is not a sub-agent function."
        ))),
    }
}

/// Start one child. The child's turn is a normal `engine_turn::run`; this
/// function only creates its conversation and records it.
pub fn spawn(
    state: &Arc<AppState>,
    parent_id: &str,
    args: SpawnArgs,
    parent_owned: bool,
) -> Result<AgentInfo, String> {
    let parent = state.store.load(parent_id)?;
    if parent.meta.remote {
        return Err("This conversation is a cached copy; its sub-agents belong to its owner.".into());
    }
    let task = args.task.trim();
    if task.is_empty() {
        return Err("A sub-agent needs a task.".into());
    }
    if task.chars().count() > 16_000 {
        return Err("That brief is too long; keep it under 16,000 characters.".into());
    }
    // The child runs where this script runs. A spawn inside a script sent to
    // another machine starts the child there; that machine is its host.
    let machine = local_machine_name(state);
    let machine = machine.as_str();
    let depth = parent
        .meta
        .agent
        .as_ref()
        .map(|agent| agent.depth.saturating_add(1))
        .unwrap_or(1);
    if depth > state.cfg.engine.max_subagent_depth {
        return Err("Sub-agents are nested too deeply. Finish this piece before starting another.".into());
    }
    let _slot = lock(&state.subagents.slots);
    let running = lock(&state.subagents.children).len();
    if running >= state.cfg.engine.max_subagents {
        return Err(format!(
            "There are already {running} sub-agents running. Wait for one to finish before starting another."
        ));
    }

    let title = args
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(|title| title.chars().take(80).collect::<String>())
        .unwrap_or_else(|| first_line(task));
    let cwd = args.cwd.as_deref().map(str::trim).filter(|cwd| !cwd.is_empty());

    let mut chat = Chat::new();
    let child_id = chat.meta.id.clone();
    chat.meta.title = title.clone();
    chat.meta.model = parent.meta.model.clone();
    chat.meta.device_id = Some(local_device_id(state));
    chat.meta.device_name = Some(local_machine_name(state));
    chat.meta.agent = Some(SubAgentMeta {
        parent: parent_id.to_string(),
        task: task.to_string(),
        title: title.clone(),
        machine: machine.to_string(),
        state: RUNNING.to_string(),
        started_at: now_ms(),
        finished_at: None,
        summary: None,
        error: None,
        depth,
        parent_owned,
    });

    // A child starts in the parent's working directory when one is set. An
    // explicit cwd is the child's own, on the machine that runs this script.
    if let Some(cwd) = cwd {
        state.settings.set_chat_cwd(&child_id, cwd)?;
    } else if let Some(path) = state.settings.chat_cwd(parent_id) {
        let _ = state.settings.set_chat_cwd(&child_id, &path.to_string_lossy());
    }

    let mut brief = String::with_capacity(task.len() + 160);
    brief.push_str(task);
    brief.push_str(&format!("\n\n[You are running on {machine}."));
    if let Some(cwd) = cwd {
        brief.push_str(&format!(
            " Start in {cwd}; use cwd.set if you are not there."
        ));
    }
    brief.push(']');

    let mut message = Message::new("user", &brief, "complete");
    message.origin = Some(format!("the agent on {}", local_machine_name(state)));
    chat.messages.push(message);
    chat.refresh_meta();
    state.store.create(&mut chat)?;

    let child = Arc::new(Child::new());
    lock(&state.subagents.children).insert(child_id.clone(), child);
    emit(state);
    state.sync.wake();

    let child_state = state.clone();
    let spawned_id = child_id.clone();
    crate::rt::spawn(run_child(child_state, spawned_id));

    info(state, &chat.meta).ok_or_else(|| "The sub-agent could not be read back.".into())
}

/// Run one child turn, and close it even if the turn panics. A panic in a
/// spawned task is otherwise invisible; the child would stay "running" in the
/// tree and a parent waiting on it would wait forever.
pub async fn run_child(state: Arc<AppState>, child_id: String) {
    use futures_util::FutureExt;
    let outcome = std::panic::AssertUnwindSafe(crate::engine_turn::run(
        state.clone(),
        child_id.clone(),
    ))
    .catch_unwind()
    .await;
    if outcome.is_err() {
        turn_finished(
            &state,
            &child_id,
            TurnResult::failed("The sub-agent stopped unexpectedly."),
        );
    }
}

/// A message from the parent to its child, as an ordinary user turn.
pub fn send(
    state: &Arc<AppState>,
    parent: &str,
    id: &str,
    message: &str,
) -> Result<AgentSummary, String> {
    let text = message.trim();
    if text.is_empty() {
        return Err("The message is empty.".into());
    }
    let chat = owned_child(state, parent, id)?;
    if !is_local(state, &chat.meta) {
        return Err(format!(
            "This sub-agent runs on {}. Send it there.",
            chat.meta
                .device_name
                .as_deref()
                .unwrap_or("another machine")
        ));
    }
    if chat
        .meta
        .agent
        .as_ref()
        .is_some_and(|agent| agent.state == RUNNING)
    {
        return Err("This sub-agent is still working. Wait for it, or stop it, before sending another message.".into());
    }
    let mut message = Message::new("user", text, "complete");
    message.origin = Some(format!("the agent on {}", local_machine_name(state)));
    state.store.update(id, |stored| {
        stored.messages.push(message);
        stored.meta.updated_at = now_ms();
        if let Some(agent) = stored.meta.agent.as_mut() {
            agent.state = RUNNING.into();
            agent.finished_at = None;
            agent.error = None;
        }
    })?;
    lock(&state.subagents.children).insert(id.to_string(), Arc::new(Child::new()));
    crate::turn::kick(state.clone(), id.to_string());
    state.sync.wake();
    emit(state);
    let updated = state.store.load(id)?;
    summary(state, &updated.meta).ok_or_else(|| "The sub-agent could not be read back.".into())
}

pub fn wait(
    state: &Arc<AppState>,
    parent: &str,
    id: &str,
    timeout: Option<u64>,
) -> Result<Value, String> {
    let chat = owned_child(state, parent, id)?;
    if !is_local(state, &chat.meta) {
        return Err(format!(
            "This sub-agent runs on {}. Its result will sync when it finishes; use agents.list to check.",
            chat.meta
                .device_name
                .as_deref()
                .unwrap_or("another machine")
        ));
    }
    let timeout = Duration::from_secs(timeout.unwrap_or(120).clamp(1, 300));
    let child = lock(&state.subagents.children).get(id).cloned();
    if let Some(child) = child {
        if let Some(settled) = child.wait(timeout) {
            // The parent has seen the result in this turn; the note is already in
            // the store, but it must not start a second turn just to repeat it.
            lock(&state.subagents.wakes)
                .get_mut(parent)
                .map(|list| list.retain(|wake| wake.child != id));
            return Ok(json!({
                "id": id,
                "state": if settled.stopped { STOPPED } else if settled.error.is_some() { FAILED } else { DONE },
                "summary": settled.summary,
                "error": settled.error,
            }));
        }
        let state = chat
            .meta
            .agent
            .as_ref()
            .map(|agent| display_state(agent, &chat))
            .unwrap_or_else(|| RUNNING.into());
        return Ok(json!({
            "id": id,
            "state": state,
            "note": if state == "needs_input" {
                "The sub-agent is waiting for an answer in its own conversation."
            } else {
                "Still working. Wait again or read its conversation from the tree."
            },
        }));
    }
    let agent = chat
        .meta
        .agent
        .as_ref()
        .ok_or_else(|| "That conversation is not a sub-agent.".to_string())?;
    if agent.state != RUNNING {
        // The parent has the result in this turn, even though the child is
        // already gone from the live map: the queued wake goes the same way as a
        // parked wait's, so the note does not start a second turn just to
        // repeat what was just read.
        lock(&state.subagents.wakes)
            .get_mut(parent)
            .map(|list| list.retain(|wake| wake.child != id));
    }
    Ok(json!({
        "id": id,
        "state": agent.state,
        "summary": agent.summary,
        "error": agent.error,
        "note": if agent.state == RUNNING {
            "No live run is held by this process; it may still be finishing."
        } else {
            ""
        },
    }))
}

/// Stop for the UI or a controller: the id is enough because the window is
/// already looking at the child's conversation.
pub fn stop(state: &Arc<AppState>, id: &str) -> Result<(), String> {
    let chat = state.store.load(id)?;
    if !is_local(state, &chat.meta) {
        return Err(format!(
            "This sub-agent runs on {}.",
            chat.meta
                .device_name
                .as_deref()
                .unwrap_or("another machine")
        ));
    }
    stop_local(state, id);
    Ok(())
}

/// Stop on behalf of a parent turn: only a child of that conversation may be
/// stopped, so a script cannot reach another chat's work.
fn stop_owned(state: &Arc<AppState>, parent: &str, id: &str) -> Result<(), String> {
    owned_child(state, parent, id)?;
    stop(state, id)
}

fn stop_local(state: &Arc<AppState>, id: &str) {
    if let Some(token) = lock(&state.streams).get(id).cloned() {
        token.cancel();
    }
    let _ = state.store.update(id, |chat| {
        if let Some(agent) = chat.meta.agent.as_mut() {
            if agent.state != DONE && agent.state != FAILED {
                agent.state = STOPPED.into();
                agent.finished_at = Some(now_ms());
            }
        }
        chat.meta.updated_at = now_ms();
    });
    if let Some(child) = lock(&state.subagents.children).remove(id) {
        child.settle(None, None, true);
    }
    emit(state);
    state.sync.wake();
}

/// Stop every child of `parent` (the Stop-all button on the chat board).
pub fn stop_for_parent(state: &Arc<AppState>, parent: &str) {
    let ids: Vec<String> = state
        .store
        .list()
        .unwrap_or_default()
        .into_iter()
        .filter(|meta| {
            meta.agent
                .as_ref()
                .is_some_and(|agent| agent.parent == parent && agent.state == RUNNING)
        })
        .map(|meta| meta.id)
        .collect();
    for id in ids {
        stop_local(state, &id);
    }
}

/// A parent chat is being deleted: its sub-agent conversations go with it.
pub fn delete_for_parent(state: &Arc<AppState>, parent: &str) {
    let ids: Vec<String> = state
        .store
        .list()
        .unwrap_or_default()
        .into_iter()
        .filter(|meta| meta.agent.as_ref().is_some_and(|agent| agent.parent == parent))
        .map(|meta| meta.id)
        .collect();
    for id in ids {
        delete_for_parent(state, &id);
        stop_local(state, &id);
        let _ = state.store.delete(&id);
    }
    emit(state);
}

/// A child turn ended. The turn driver calls this once, after the final
/// message is saved. `parent` is read from the child's own metadata.
pub fn turn_finished(state: &Arc<AppState>, child_id: &str, result: TurnResult) {
    let Ok(chat) = state.store.load(child_id) else {
        return;
    };
    let Some(agent) = chat.meta.agent.as_ref() else {
        return;
    };
    let parent = agent.parent.clone();
    finish(state, &parent, child_id, result);
}

/// Record a child's ending, append the note to the parent, and wake the parent
/// if it is idle. The store is the durable copy; this function only closes the
/// live handle.
pub fn finish(state: &Arc<AppState>, parent: &str, child_id: &str, result: TurnResult) {
    let summary = truncate(&result.text, MAX_SUMMARY);
    let error = result.error.as_deref().map(|error| truncate(error, 1_500));
    let mut final_state = if result.stopped {
        STOPPED
    } else if error.is_some() {
        FAILED
    } else {
        DONE
    };
    let owned = state
        .store
        .load(child_id)
        .ok()
        .and_then(|chat| chat.meta.agent.map(|agent| agent.parent_owned))
        .unwrap_or(false);
    let updated = state.store.update(child_id, |chat| {
        if let Some(agent) = chat.meta.agent.as_mut() {
            // A user's stop wins over a late finish.
            if agent.state == STOPPED {
                final_state = STOPPED;
            }
            agent.state = final_state.into();
            agent.finished_at = Some(now_ms());
            agent.summary = if final_state == DONE { Some(summary.clone()) } else { None };
            agent.error = error.clone();
        }
        chat.meta.updated_at = now_ms();
    });
    if updated.is_err() {
        settle_child(state, child_id, final_state, &summary, error.as_deref());
        emit(state);
        return;
    }
    // A child started by a script relayed to another machine must not wake the
    // parent there: the parent's own host is the one that answers. The child's
    // state still syncs, so the person sees it in the tree.
    if owned {
        let note = completion_note(state, child_id, final_state, &summary, error.as_deref());
        if let Ok(note) = note {
            let mut message = Message::new("system", &note, "complete");
            message.hidden = true;
            let note_id = message.id.clone();
            if state
                .store
                .update(parent, |chat| {
                    chat.messages.push(message);
                    chat.meta.updated_at = now_ms();
                })
                .is_ok()
            {
                lock(&state.subagents.wakes)
                    .entry(parent.to_string())
                    .or_default()
                    .push(Wake {
                        child: child_id.to_string(),
                        note: note_id,
                    });
            }
        }
    }
    // The live handle closes only after the note and its wake exist: a `wait`
    // parked on the child wakes from `settle` and drops the wake itself, so the
    // entry has to be queued before it looks.
    settle_child(state, child_id, final_state, &summary, error.as_deref());
    emit(state);
    state.sync.wake();
    if owned {
        parent_turn_finished(state, parent);
    }
}

/// Close the live handle of a child that ended, waking any parked `wait`.
fn settle_child(
    state: &AppState,
    child_id: &str,
    final_state: &str,
    summary: &str,
    error: Option<&str>,
) {
    if let Some(child) = lock(&state.subagents.children).remove(child_id) {
        child.settle(
            if final_state == DONE { Some(summary.to_string()) } else { None },
            error.map(str::to_string),
            final_state == STOPPED,
        );
    }
}

/// The parent has just ended a turn. Children that finished while it was busy
/// get one wake turn now, together, so none of their notes sits unread — and
/// none of them starts a turn of its own.
pub fn parent_turn_finished(state: &Arc<AppState>, parent: &str) {
    if state.turns.is_busy(parent) || state.turns.is_queued(parent) {
        return;
    }
    if drain_wakes(state, parent) {
        crate::turn::kick(state.clone(), parent.to_string());
    }
}

/// Take every queued wake of `parent` and say whether any of them still
/// points at a note the model will read. A note folded into a summary is
/// already part of the context the next turn starts from: waking the parent
/// for it would only produce a turn with nothing new to answer.
fn drain_wakes(state: &AppState, parent: &str) -> bool {
    let due = lock(&state.subagents.wakes)
        .remove(parent)
        .unwrap_or_default();
    if due.is_empty() {
        return false;
    }
    match state.store.load(parent) {
        Ok(chat) => {
            let live = &chat.messages[crate::compact::context_start(&chat)..];
            due.iter()
                .any(|wake| live.iter().any(|message| message.id == wake.note))
        }
        // Without the chat there is no telling which note survived: keep the
        // wake rather than drop an answer a child left for its parent.
        Err(_) => true,
    }
}

/// Mark children that were running when the process died as failed, and clear
/// their half-written assistant. A controller's copy of a child on another
/// machine is left alone: its owner is the one that knows it died.
pub fn recover(state: &Arc<AppState>) {
    let device_id = local_device_id(state);
    let Ok(chats) = state.store.list() else {
        return;
    };
    for meta in chats {
        let Some(agent) = meta.agent.as_ref() else {
            continue;
        };
        if agent.state != RUNNING {
            continue;
        }
        if meta.device_id.as_deref() != Some(device_id.as_str()) {
            continue;
        }
        let _ = state.store.update(&meta.id, |chat| {
            let now = now_ms();
            if let Some(agent) = chat.meta.agent.as_mut() {
                agent.state = FAILED.into();
                agent.finished_at = Some(now);
                agent.error = Some("Hook closed before this sub-agent finished.".into());
            }
            for message in &mut chat.messages {
                if message.status == "streaming" {
                    message.status = "error".into();
                    message.error = Some("Hook closed before this sub-agent finished.".into());
                }
            }
            chat.meta.updated_at = now;
        });
    }
}

/// Cancel every live child, for sign-out and account deletion.
pub fn kill_all(state: &AppState) {
    let ids: Vec<String> = lock(&state.subagents.children).keys().cloned().collect();
    for id in &ids {
        if let Some(token) = lock(&state.streams).get(id).cloned() {
            token.cancel();
        }
        let _ = state.store.update(id, |chat| {
            if let Some(agent) = chat.meta.agent.as_mut() {
                if agent.state == RUNNING {
                    agent.state = STOPPED.into();
                    agent.finished_at = Some(now_ms());
                    agent.error = Some("Hook stopped before this sub-agent finished.".into());
                }
            }
            chat.meta.updated_at = now_ms();
        });
    }
    lock(&state.subagents.children).clear();
}

fn owned_child(state: &Arc<AppState>, parent: &str, id: &str) -> Result<Chat, String> {
    let chat = state.store.load(id)?;
    let owned = chat
        .meta
        .agent
        .as_ref()
        .is_some_and(|agent| agent.parent == parent);
    if !owned {
        return Err("That sub-agent does not belong to this conversation.".into());
    }
    Ok(chat)
}

fn completion_note(
    state: &Arc<AppState>,
    child_id: &str,
    final_state: &str,
    summary: &str,
    error: Option<&str>,
) -> Result<String, String> {
    let chat = state.store.load(child_id)?;
    let agent = chat
        .meta
        .agent
        .as_ref()
        .ok_or_else(|| "That conversation is not a sub-agent.".to_string())?;
    let title = if chat.meta.title == DEFAULT_TITLE {
        &agent.title
    } else {
        &chat.meta.title
    };
    let where_ = if agent.machine.trim().is_empty() {
        String::new()
    } else {
        format!(" on {}", agent.machine)
    };
    let mut note = format!("[Sub-agent \"{title}\" {final_state}{where_}.]");
    if final_state == DONE {
        if summary.trim().is_empty() {
            note.push_str("\nIt finished without a written answer.");
        } else {
            note.push('\n');
            note.push_str(summary.trim());
        }
    } else if final_state == FAILED {
        note.push_str("\nIt did not finish");
        if let Some(error) = error.map(str::trim).filter(|error| !error.is_empty()) {
            note.push_str(": ");
            note.push_str(error);
        }
        note.push('.');
    } else {
        note.push_str("\nIt was stopped before it finished.");
    }
    Ok(note)
}

pub fn emit(state: &AppState) {
    let overview = overview(state);
    state.events.emit("hook://agents", &overview);
    if let Ok(payload) = serde_json::to_value(&overview) {
        // The chats whose stream is mirrored to the relay: those a controller
        // is driving here, and those this machine holds the turn lease for.
        let mut watched: HashSet<String> = state
            .leased_chats
            .lock()
            .map(|chats| chats.clone())
            .unwrap_or_default();
        if let Ok(chats) = state.remote_chats.lock() {
            watched.extend(chats.iter().cloned());
        }
        for chat_id in &watched {
            let _ = state.relay.publish(
                chat_id,
                json!({ "type": "agents", "overview": payload }),
            );
        }
    }
}

pub fn overview(state: &AppState) -> Overview {
    let agents: Vec<AgentSummary> = state
        .store
        .list()
        .unwrap_or_default()
        .iter()
        .filter_map(|meta| summary(state, meta))
        .collect();
    let working = agents.iter().filter(|agent| agent.state == RUNNING).count();
    Overview {
        working,
        live: working,
        agents,
    }
}

fn summary(state: &AppState, meta: &ChatMeta) -> Option<AgentSummary> {
    let info = info(state, meta)?;
    Some(AgentSummary {
        id: info.id,
        chat_id: info.chat_id,
        title: info.title,
        project: info.project,
        state: info.state,
        steps: info.steps,
        plan: info.plan,
        plan_title: info.plan_title,
        created_at: info.created_at,
        updated_at: info.updated_at,
        finished_at: info.finished_at,
        error: info.error,
        waiting: false,
        direct: false,
        device_id: info.device_id,
        device_name: info.device_name,
    })
}

fn info(state: &AppState, meta: &ChatMeta) -> Option<AgentInfo> {
    let agent = meta.agent.as_ref()?;
    let chat = state.store.load(&meta.id).ok()?;
    let parent_title = state
        .store
        .load(&agent.parent)
        .map(|parent| parent.meta.title)
        .unwrap_or_else(|_| "Sub-agent".into());
    let steps = chat
        .messages
        .iter()
        .filter(|message| message.role == "assistant" && message.tool_calls.is_some())
        .count() as u32;
    let last_step = chat.messages.iter().rev().find_map(|message| {
        message
            .tool_calls
            .as_ref()
            .and_then(|calls| calls.last())
            .map(|call| call.name.clone())
    });
    let last_message = chat
        .messages
        .iter()
        .rev()
        .find(|message| {
            message.role == "assistant"
                && !message.hidden
                && !message.content.trim().is_empty()
                && message.status != "streaming"
        })
        .map(|message| truncate(&message.content, 280));
    let local_name = local_machine_name(state);
    let local_id = local_device_id(state);
    let title = if meta.title != DEFAULT_TITLE {
        meta.title.clone()
    } else if agent.title.trim().is_empty() {
        first_line(&agent.task)
    } else {
        agent.title.clone()
    };
    let display = display_state(agent, &chat);
    Some(AgentInfo {
        id: meta.id.clone(),
        // The board groups a run under the conversation that started it. The
        // inspector and Stop use `id`, which is the child's own chat.
        chat_id: agent.parent.clone(),
        project: parent_title,
        project_path: state
            .settings
            .chat_cwd(&meta.id)
            .map(|path| path.to_string_lossy().to_string())
            .unwrap_or_default(),
        title,
        task: agent.task.clone(),
        session_id: String::new(),
        state: display,
        created_at: meta.created_at,
        updated_at: meta.updated_at,
        finished_at: agent.finished_at,
        steps,
        last_step,
        last_message,
        error: agent.error.clone(),
        plan: Vec::new(),
        plan_title: None,
        direct: false,
        device_id: meta.device_id.clone().unwrap_or(local_id),
        device_name: meta.device_name.clone().unwrap_or(local_name),
    })
}

pub fn transcript(state: &Arc<AppState>, id: &str) -> Result<AgentTranscript, String> {
    let chat = state.store.load(id)?;
    let agent = chat
        .meta
        .agent
        .as_ref()
        .ok_or_else(|| "That conversation is not a sub-agent.".to_string())?;
    let parent_title = state
        .store
        .load(&agent.parent)
        .map(|parent| parent.meta.title)
        .unwrap_or_else(|_| "Sub-agent".into());
    let results: HashMap<&str, &Message> = chat
        .messages
        .iter()
        .filter(|message| message.role == "tool")
        .filter_map(|message| message.tool_call_id.as_deref().map(|id| (id, message)))
        .collect();
    let mut items: Vec<TranscriptItem> = Vec::new();
    let mut seen_tools: HashSet<String> = HashSet::new();

    for message in &chat.messages {
        match message.role.as_str() {
            "user" if !message.hidden => {
                if !message.content.trim().is_empty() {
                    items.push(text_item(&message.id, "user", &message.content, MAX_TRANSCRIPT_TEXT));
                }
            }
            "question" => {
                let mut text = String::from("Waiting for an answer:");
                if let Some(question) = &message.question {
                    for item in &question.questions {
                        text.push_str("
- ");
                        text.push_str(&item.question);
                        if !item.options.is_empty() {
                            let labels: Vec<&str> =
                                item.options.iter().map(|option| option.label.as_str()).collect();
                            text.push_str(" (");
                            text.push_str(&labels.join(" / "));
                            text.push(')');
                        }
                    }
                } else if !message.content.trim().is_empty() {
                    text.push(' ');
                    text.push_str(message.content.trim());
                }
                items.push(text_item(&message.id, "text", &text, MAX_TRANSCRIPT_TEXT));
            }
            "assistant" => {
                if !message.content.trim().is_empty() {
                    items.push(text_item(&message.id, "text", &message.content, MAX_TRANSCRIPT_TEXT));
                }
                if let Some(reasoning) = message
                    .reasoning
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                {
                    items.push(text_item(
                        &format!("{}:thinking", message.id),
                        "thinking",
                        reasoning,
                        MAX_TRANSCRIPT_TEXT,
                    ));
                }
                for call in message.tool_calls.as_deref().unwrap_or_default() {
                    let result = results.get(call.id.as_str());
                    if let Some(result) = result {
                        seen_tools.insert(result.id.clone());
                    }
                    items.push(tool_item(call, result.copied(), agent.state.as_str()));
                }
            }
            "tool" => {
                if !seen_tools.contains(&message.id) {
                    items.push(TranscriptItem {
                        id: message.id.clone(),
                        kind: "tool".into(),
                        text: None,
                        name: Some("tool".into()),
                        args: None,
                        output: Some(truncate(&message.content, MAX_TRANSCRIPT_OUTPUT)),
                        is_error: message.status == "error",
                        status: Some(if message.status == "error" { "error" } else { "done" }.into()),
                    });
                }
            }
            _ => {}
        }
    }

    let truncated = items.len() > MAX_TRANSCRIPT_ITEMS;
    if truncated {
        items.drain(0..items.len() - MAX_TRANSCRIPT_ITEMS);
    }

    Ok(AgentTranscript {
        id: id.to_string(),
        title: if chat.meta.title != DEFAULT_TITLE {
            chat.meta.title.clone()
        } else {
            agent.title.clone()
        },
        project: parent_title,
        state: display_state(agent, &chat),
        live: agent.state == RUNNING,
        items,
        truncated,
    })
}

/// A child parked on a `question` message is waiting for the person, even
/// though its engine turn is still alive. The tree and the board show that
/// state; the answer lives in the child conversation.
fn display_state(agent: &SubAgentMeta, chat: &Chat) -> String {
    if agent.state == RUNNING {
        let waiting = chat
            .messages
            .iter()
            .rev()
            .find(|message| !message.hidden && matches!(message.role.as_str(), "user" | "assistant" | "question"))
            .is_some_and(|message| message.role == "question" && message.status == "waiting");
        if waiting {
            return "needs_input".into();
        }
    }
    agent.state.clone()
}

fn text_item(id: &str, kind: &str, text: &str, max: usize) -> TranscriptItem {
    TranscriptItem {
        id: id.to_string(),
        kind: kind.into(),
        text: Some(truncate(text, max)),
        name: None,
        args: None,
        output: None,
        is_error: false,
        status: None,
    }
}

fn tool_item(
    call: &ToolCallRecord,
    result: Option<&Message>,
    agent_state: &str,
) -> TranscriptItem {
    let args = serde_json::from_str(&call.arguments).ok();
    let is_error = result.is_some_and(|message| message.status == "error");
    let status = if result.is_some() {
        if is_error {
            "error"
        } else {
            "done"
        }
    } else if agent_state == RUNNING {
        "running"
    } else {
        "done"
    };
    TranscriptItem {
        id: format!("{}:{}", call.id, call.name),
        kind: "tool".into(),
        text: None,
        name: Some(call.name.clone()),
        args,
        output: result.map(|message| truncate(&message.content, MAX_TRANSCRIPT_OUTPUT)),
        is_error,
        status: Some(status.into()),
    }
}

/// The machine this process is running on, by the name `machines.list` uses.
pub fn local_machine_name(state: &AppState) -> String {
    crate::devices::local_name(state)
}

fn local_device_id(state: &AppState) -> String {
    crate::devices::local_id(state)
}

fn is_local(state: &AppState, meta: &ChatMeta) -> bool {
    meta.device_id
        .as_deref()
        .map(|id| id == local_device_id(state) || id.is_empty())
        .unwrap_or(true)
}

fn first_line(task: &str) -> String {
    let line = task
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("Sub-agent");
    truncate(line, 80)
}


#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Message;

    fn child(state: &str) -> SubAgentMeta {
        SubAgentMeta {
            parent: "parent".into(),
            task: "Do the thing".into(),
            title: "Do the thing".into(),
            machine: "test".into(),
            state: state.into(),
            started_at: 0,
            finished_at: None,
            summary: None,
            error: None,
            depth: 1,
            parent_owned: true,
        }
    }

    #[test]
    fn a_waiting_question_is_needs_input_not_running() {
        let mut chat = Chat::new();
        let mut message = Message::new(crate::question::ROLE, "", crate::question::STATUS_WAITING);
        message.question = Some(crate::question::Questionnaire {
            questions: vec![crate::question::Question {
                question: "Which folder?".into(),
                header: None,
                options: Vec::new(),
                multi: false,
            }],
            answers: None,
        });
        chat.messages.push(message);
        assert_eq!(display_state(&child(RUNNING), &chat), "needs_input");
    }

    #[test]
    fn a_running_child_with_no_question_stays_running() {
        let mut chat = Chat::new();
        chat.messages.push(Message::new("user", "go", "complete"));
        assert_eq!(display_state(&child(RUNNING), &chat), RUNNING);
        assert_eq!(display_state(&child(DONE), &chat), DONE);
    }

    fn new_parent(state: &Arc<AppState>) -> String {
        let mut chat = Chat::new();
        let id = chat.meta.id.clone();
        state.store.create(&mut chat).expect("a parent chat");
        id
    }

    fn new_child(state: &Arc<AppState>, parent: &str) -> String {
        let mut chat = Chat::new();
        let id = chat.meta.id.clone();
        let mut agent = child(RUNNING);
        agent.parent = parent.to_string();
        chat.meta.agent = Some(agent);
        state.store.create(&mut chat).expect("a child chat");
        id
    }

    fn queued_wakes(state: &Arc<AppState>, parent: &str) -> Vec<String> {
        lock(&state.subagents.wakes)
            .get(parent)
            .map(|list| list.iter().map(|wake| wake.child.clone()).collect())
            .unwrap_or_default()
    }

    #[test]
    fn a_wait_that_finds_the_child_already_finished_still_drops_its_wake() {
        let state = crate::state::test_state("wakes-wait-store");
        let parent = new_parent(&state);
        let child_id = new_child(&state, &parent);
        assert!(state.turns.begin(&parent));
        finish(&state, &parent, &child_id, TurnResult::done("finished"));
        assert_eq!(queued_wakes(&state, &parent), vec![child_id.clone()]);

        // wait() finds the child already finished - it left the live map when it
        // settled - so it answers from the store: the result comes back and the
        // queued wake goes with it.
        let result = wait(&state, &parent, &child_id, Some(1)).expect("the result");
        assert_eq!(result["state"], DONE);
        assert!(result["summary"].as_str().unwrap_or("").contains("finished"));
        assert!(queued_wakes(&state, &parent).is_empty(), "the wake goes with the result");

        // The turn ends: nothing is left to wake for.
        crate::turn::finish(&state, &parent);
        assert!(!drain_wakes(&state, &parent));
        parent_turn_finished(&state, &parent);
        assert!(!state.turns.is_busy(&parent) && !state.turns.is_queued(&parent));
    }

    #[test]
    fn a_finished_turn_drains_every_pending_wake_into_one_turn() {
        let state = crate::state::test_state("wakes-drain-one");
        let parent = new_parent(&state);
        let children: Vec<String> = (0..3).map(|_| new_child(&state, &parent)).collect();
        // Three children finish during the parent's turn: three notes, three wakes.
        assert!(state.turns.begin(&parent));
        for child_id in &children {
            finish(&state, &parent, child_id, TurnResult::done("done"));
        }
        assert_eq!(queued_wakes(&state, &parent).len(), 3);
        crate::turn::finish(&state, &parent);

        // One turn end takes all three wakes and asks for one wake turn; the next
        // turn end finds nothing left to ask for.
        parent_turn_finished(&state, &parent);
        assert!(queued_wakes(&state, &parent).is_empty(), "every wake is taken, not one");
        assert!(!drain_wakes(&state, &parent), "nothing left for the next turn end");
        parent_turn_finished(&state, &parent);
        assert!(queued_wakes(&state, &parent).is_empty());
    }

    #[test]
    fn a_wake_for_a_note_folded_into_a_summary_does_not_start_a_turn() {
        let state = crate::state::test_state("wakes-folded");
        let parent = new_parent(&state);
        let child_id = new_child(&state, &parent);
        assert!(state.turns.begin(&parent));
        finish(&state, &parent, &child_id, TurnResult::done("done"));
        // A fold lands before the turn ends: the note is now behind the
        // compaction marker, part of the summary the next request starts from.
        state
            .store
            .update(&parent, |chat| {
                let mut marker = Message::compaction("the summary");
                marker.status = "complete".into();
                chat.messages.push(marker);
            })
            .expect("the fold");
        crate::turn::finish(&state, &parent);

        assert_eq!(queued_wakes(&state, &parent).len(), 1);
        parent_turn_finished(&state, &parent);
        assert!(queued_wakes(&state, &parent).is_empty(), "the folded wake is dropped");
        assert!(
            !state.turns.is_busy(&parent) && !state.turns.is_queued(&parent),
            "no turn starts for a note the summary already carries"
        );
    }
}
