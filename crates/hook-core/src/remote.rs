//! What to do with a request that arrives over the relay.
//!
//! The transport (`relay.rs`) only routes frames. This is where a controller's
//! command becomes a local `AgentManager` action on the machine that hosts the
//! run, and where the answer is shaped for the caller.
//!
//! A controller never executes an agent itself. A "this computer" command from
//! Hook Workspace or HookChat is still an RPC: the relay routes it to the Hook
//! host on that machine, which is the one process that owns the engine.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::state::AppState;
use crate::relay::RpcFailure;
use crate::store::{Chat, Message};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartParams {
    chat_id: String,
    #[serde(default)]
    project: String,
    #[serde(default)]
    folder: Option<String>,
    /// A folder start is the user's own conversation with the engine (a direct
    /// chat) unless the chat agent asked for it. Then it is an ordinary run in a
    /// folder that is not one of the account's projects: the chat agent still
    /// writes the brief and the checklist and is woken when the run settles, but
    /// nothing about it is uploaded and there is no repository to pull or push.
    #[serde(default)]
    managed: bool,
    task: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    resume_session: Option<String>,
    #[serde(default)]
    plan: Vec<String>,
    /// The caller's copy of the conversation. It is merged by message id before
    /// the run starts, so the host's chat agent can answer a note even when the
    /// controller's last message has not reached sync yet.
    #[serde(default)]
    chat: Option<Chat>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentParams {
    agent_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListParams {
    #[serde(default)]
    chat_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SteerParams {
    agent_id: String,
    text: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnswerParams {
    agent_id: String,
    answer: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatParams {
    chat_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionsParams {
    #[serde(default)]
    project: String,
    /// A folder that is not one of the account's projects, as `folders.browse`
    /// listed it. Exactly one of `project` and `folder` is given.
    #[serde(default)]
    folder: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectCreateParams {
    name: String,
    #[serde(default)]
    description: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectDeleteParams {
    project: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProjectRestoreParams {
    project: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodingCreateParams {
    #[serde(default)]
    project: String,
    /// A full path, when the controller picked a folder instead of a project.
    #[serde(default)]
    folder: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowseParams {
    /// Empty lists the places to start from: home, projects, and the drives.
    #[serde(default)]
    path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PinParams {
    /// A full path this machine handed out in a listing.
    path: String,
    /// True to star it, false to remove the star.
    pinned: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodingSendParams {
    chat_id: String,
    text: String,
    #[serde(default)]
    message_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodingAnswerParams {
    chat_id: String,
    answer: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuestionParams {
    chat_id: String,
    message_id: String,
    #[serde(default)]
    answers: crate::question::IncomingAnswers,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TurnStartParams {
    chat_id: String,
    /// The device asking for the run: it gets the live stream mirrored back.
    #[serde(default)]
    from: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodeRunParams {
    chat_id: String,
    #[serde(default)]
    user_initiated: bool,
    code: String,
    timeout_ms: u64,
    max_output_bytes: usize,
    max_output_lines: usize,
    memory_bytes: usize,
    stack_bytes: usize,
    max_host_calls: usize,
    /// The machine running the turn this script is part of, so a `cleanup.add`
    /// inside it is recorded there over the relay. Absent from an older
    /// controller, where cleanup is simply unavailable.
    #[serde(default)]
    origin: String,
    #[serde(default)]
    origin_instance: String,
    /// True when the script is itself a cleanup step: it runs after the turn
    /// and cannot register or cancel cleanup (see cleanup.rs).
    #[serde(default)]
    cleanup: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CleanupChatParams {
    chat_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CleanupRegisterParams {
    chat_id: String,
    name: String,
    code: String,
    #[serde(default)]
    timeout_secs: Option<f64>,
    #[serde(default)]
    machine: String,
    machine_id: String,
    #[serde(default)]
    user_initiated: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CleanupRemoveParams {
    chat_id: String,
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodingCompactParams {
    chat_id: String,
    #[serde(default)]
    instructions: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodingRenameParams {
    chat_id: String,
    title: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobsListParams {
    chat_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobsStopParams {
    /// The conversation the job row belongs to. Optional so a caller that only
    /// knows the job id (an older window) still stops it; when present, a job
    /// of another chat is never touched.
    #[serde(default)]
    chat_id: Option<String>,
    job_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobsStopAllParams {
    chat_id: String,
}

fn fail(code: &str, message: impl Into<String>) -> RpcFailure {
    RpcFailure {
        code: code.to_string(),
        message: message.into(),
        lease: None,
    }
}

fn decode<T: for<'de> Deserialize<'de>>(params: Value) -> Result<T, RpcFailure> {
    serde_json::from_value(params).map_err(|error| fail("bad_params", error.to_string()))
}

pub async fn handle(
    state: &Arc<AppState>,
    _from: &str,
    method: &str,
    params: Value,
) -> Result<Value, RpcFailure> {
    match method {
        // A controller asks this machine to run (or carry on) a conversation's
        // turn: the chat's messages were delivered by sync, and its lease
        // passed to this host. The RPC returns at once; the turn's events are
        // mirrored to the controller over the relay like any run here.
        "turn.start" => turn_start(state, decode(params)?).await,
        // A Stop pressed on another of the account's devices, on a chat this
        // one is running: the turn's own cancel token is pulled here, where
        // the engine is.
        "turn.stop" => {
            let params: ChatParams = decode(params)?;
            let stopped = crate::session::stop_chat_turn(state, &params.chat_id);
            Ok(json!({ "chatId": params.chat_id, "stopped": stopped }))
        }
        // Background jobs live in the process that ran the chat's turn (its
        // `JobBoard` is memory only). A window in another process — Hook's
        // window while Hook Browser's host runs the turn, or another of the
        // account's machines — asks the process that owns the chat's lease for
        // the chat's list and to stop one job or all of them, instead of
        // reading its own empty board. The functions are the same ones the
        // window's own commands call.
        "jobs.list" => {
            let params: JobsListParams = decode(params)?;
            let chat_id = params.chat_id.trim().to_string();
            if chat_id.is_empty() {
                return Err(fail("bad_params", "Name a conversation."));
            }
            Ok(json!({ "chatId": chat_id, "jobs": state.jobs.views(&chat_id) }))
        }
        "jobs.stop" => {
            let params: JobsStopParams = decode(params)?;
            let job_id = params.job_id.trim().to_string();
            if job_id.is_empty() {
                return Err(fail("bad_params", "Name the job to stop."));
            }
            let chat_id = params
                .chat_id
                .as_deref()
                .map(str::trim)
                .filter(|chat| !chat.is_empty())
                .map(str::to_string);
            let stopped = crate::jobs::stop(state, chat_id.as_deref(), &job_id);
            Ok(json!({ "chatId": chat_id, "jobId": job_id, "stopped": stopped }))
        }
        "jobs.stopAll" => {
            let params: JobsStopAllParams = decode(params)?;
            let chat_id = params.chat_id.trim().to_string();
            if chat_id.is_empty() {
                return Err(fail("bad_params", "Name a conversation."));
            }
            let stopped = crate::jobs::stop_all(state, &chat_id);
            Ok(json!({ "chatId": chat_id, "stopped": stopped }))
        }
        "agent.stop" => {
            let id = params
                .get("id")
                .or_else(|| params.get("agentId"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string();
            crate::subagents::stop(state, &id)
                .map(|_| json!({ "stopped": true, "id": id }))
                .map_err(|error| fail("stop_failed", error))
        }
        "code.run" => code_run(state, decode(params)?).await,
        // Cleanup a script on this machine registered while the turn runs
        // elsewhere: the board belongs to the machine running the turn, so
        // these three keep the pending steps there and run them when that turn
        // ends.
        "cleanup.register" => cleanup_register(state, decode(params)?),
        "cleanup.list" => cleanup_list(state, decode(params)?),
        "cleanup.remove" => cleanup_remove(state, decode(params)?),
        "question.answer" => {
            let params: QuestionParams = decode(params)?;
            let _ = state.store.load(&params.chat_id).map_err(|_| {
                fail("unknown_chat", "No such conversation on this machine.")
            })?;
            crate::question::answer(state, &params.chat_id, &params.message_id, params.answers)
                .map_err(|error| fail("answer_failed", error))?;
            Ok(json!({ "chatId": params.chat_id }))
        }
        "question.decline" => {
            let params: QuestionParams = decode(params)?;
            let _ = state.store.load(&params.chat_id).map_err(|_| {
                fail("unknown_chat", "No such conversation on this machine.")
            })?;
            crate::question::decline(state, &params.chat_id, &params.message_id)
                .map_err(|error| fail("answer_failed", error))?;
            Ok(json!({ "chatId": params.chat_id }))
        }
        "projects.list" => projects(state),
        "projects.create" => projects_create(state, decode(params)?),
        "projects.delete" => projects_delete(state, decode(params)?),
        "projects.restore" => projects_restore(state, decode(params)?),
        "projects.trash" => projects_trash(state),
        "folders.browse" => folders_browse(
            state,
            decode::<BrowseParams>(params)?.path.as_deref(),
        ),
        "folders.pin" => folders_pin(state, decode(params)?),
        // The card a turn is parked on, answered from the device the user is
        // holding. The host owns the turn, so the host applies the answer.
        // A browser is a thing this machine has, so these run here and nowhere
        // else: the caller is a chat on another device (or another product on
        // this one) asking what the tabs hold, or doing something to a page.
        // The answer is a slice or one command's result, never the whole page —
        // the relay carries the part that was asked for.
        "browser.tabs" => browser(state, crate::browser::Op::Tabs, &params).await,
        "browser.read" => browser(state, crate::browser::Op::Read, &params).await,
        "browser.find" => browser(state, crate::browser::Op::Find, &params).await,
        // A script, and one raw DevTools command. Both are answered by the
        // browser that owns the tab; the caller only sees what it returned.
        "browser.eval" => browser(state, crate::browser::Op::Eval, &params).await,
        "browser.cdp" => browser(state, crate::browser::Op::Cdp, &params).await,
        // The strip itself: a new tab, one closed, one selected, one sent
        // somewhere. They are answered by the browser that draws the strip.
        "browser.open" => browser(state, crate::browser::Op::OpenTab, &params).await,
        "browser.close" => browser(state, crate::browser::Op::CloseTab, &params).await,
        "browser.show" => browser(state, crate::browser::Op::ShowTab, &params).await,
        "browser.focus" => browser(state, crate::browser::Op::FocusTab, &params).await,
        "browser.navigate" => browser(state, crate::browser::Op::Navigate, &params).await,
        "browser.fill" => browser(state, crate::browser::Op::Fill, &params).await,
        "browser.type" => browser(state, crate::browser::Op::Type, &params).await,
        "browser.upload" => browser(state, crate::browser::Op::Upload, &params).await,
        "browser.waitForText" => browser(state, crate::browser::Op::Wait, &params).await,
        // The picture a tab shows now, as base64 PNG: the caller turns it into a
        // picture in the conversation.
        "browser.screenshot" => browser(state, crate::browser::Op::Screenshot, &params).await,
        _ => Err(fail(
            "unknown_method",
            format!("Hook does not handle {method}."),
        )),
    }
}

/// The last visible user message no reply has answered yet, if any: the very
/// message `turn::user_is_waiting` looks at, returned whole so the running turn
/// can be handed it. Scans from the end for the first visible word or a
/// continue frame — a continue frame is the person asking for the rest of a
/// reply, not a new message to steer.
fn waiting_user_message(chat: &Chat) -> Option<Message> {
    let last = chat
        .messages
        .iter()
        .rev()
        .find(|m| {
            m.kind.as_deref() == Some(crate::turn::KIND_CONTINUE)
                || (!m.hidden && (m.role == "user" || m.role == "assistant"))
        })?;
    if last.kind.as_deref() == Some(crate::turn::KIND_CONTINUE) || last.role != "user" {
        return None;
    }
    Some(last.clone())
}

/// Start a conversation's turn from a controller's request.
///
/// The chat's copy must already be here — sync delivers the messages, and this
/// machine holds the lease the controller passed on. The last reply is marked
/// interrupted first (the streaming row the previous machine left), so the
/// continue path picks up from the last checkpointed round rather than
/// retrying it. Only ordinary conversations this machine owns can be started
/// this way; a sub-agent or cached remote copy is refused.
///
/// A conversation already running here is not refused outright: the caller's
/// unanswered message is steered into the running turn (the same way a message
/// typed into the window is), or — when nothing is waiting — the answer is
/// `busy`.
async fn turn_start(state: &Arc<AppState>, params: TurnStartParams) -> Result<Value, RpcFailure> {
    let chat_id = params.chat_id.trim().to_string();
    // The controller pushed the conversation (the message just sent, or the
    // rounds the machine that stopped had checkpointed) a moment before this
    // call; pull it now rather than wait for the next sync cycle.
    if let Err(error) = state.sync.pull_now().await {
        crate::turn::trace(&format!("turn.start could not pull first: {error}"));
    }
    // The chat is not open in a window here: pull its own rows (the message
    // the controller just wrote, the rounds a stopped machine checkpointed).
    if let Err(error) = state.sync.refresh_chat_now(&chat_id).await {
        crate::turn::trace(&format!("turn.start could not refresh the chat: {error}"));
    }
    let chat = state
        .store
        .load(&chat_id)
        .map_err(|_| fail("unknown_chat", "No copy of that conversation is on this machine yet."))?;
    if chat.meta.agent.is_some() || chat.meta.remote || chat.meta.is_local_only() {
        return Err(fail(
            "not_here",
            "That conversation cannot be run on this machine.",
        ));
    }
    if state.turns.is_busy(&chat_id) {
        // A turn is running in this process already: never a second engine on
        // the same chat. The message the other window sent is the last
        // unanswered one in this copy; hand it to the running turn's inbox so
        // the engine reads it at its next step and cuts its current stream. The
        // row is already in the chat (pull above, or sync before), and `steer`
        // does not insert it twice.
        if let Some(message) = waiting_user_message(&chat) {
            match crate::engine_turn::steer(state, &chat_id, message) {
                Ok(true) => {
                    return Ok(json!({ "chatId": chat_id, "started": true, "steered": true }));
                }
                // The turn ended between the busy check and the push: fall
                // through and start the turn the ordinary way.
                Ok(false) => {}
                Err(error) => return Err(fail("start_failed", error)),
            }
        } else {
            return Err(fail(
                "busy",
                "This machine is already running that conversation.",
            ));
        }
    }
    if !params.from.trim().is_empty() {
        mark_remote(state, &chat_id);
    }
    if crate::turn::can_continue(&chat) {
        // A reply that was cut off on the other machine: continue from its
        // last finished round.
        crate::turn::continue_chat(state, &chat_id, None)
            .map_err(|error| fail("start_failed", error))?;
        return Ok(json!({ "chatId": chat_id, "started": true }));
    }
    let settled = state
        .store
        .update(&chat_id, |stored| {
            let mut changed = false;
            for message in &mut stored.messages {
                if message.role == "assistant" && message.status == "streaming" {
                    message.status = crate::turn::STATUS_INTERRUPTED.to_string();
                    changed = true;
                }
            }
            if changed {
                stored.meta.updated_at = crate::store::now_ms();
            }
        })
        .map_err(|error| fail("start_failed", error))?;
    if crate::turn::can_continue(&settled) {
        crate::turn::continue_chat(state, &chat_id, None)
            .map_err(|error| fail("start_failed", error))?;
        return Ok(json!({ "chatId": chat_id, "started": true }));
    }
    // The conversation needs a fresh turn: the controller's message was pushed
    // to it and this host is to answer it. The relay mirrors the stream back
    // while the controller's window is subscribed to the chat.
    if !crate::turn::can_continue(&settled) && !crate::turn::user_is_waiting(&settled) {
        return Err(fail(
            "nothing_to_run",
            "There is no unanswered message in that conversation.",
        ));
    }
    // A turn a controller asked this machine to run answers the controller's
    // message: no window on this computer is showing anything for it, so it
    // carries no context (and any context left from an earlier local message
    // must not attach here).
    state.set_turn_context(&chat_id, None);
    crate::turn::kick(state.clone(), chat_id.clone());
    Ok(json!({ "chatId": chat_id, "started": true }))
}

/// Run one `execute_code` script for a controller. The script is the whole
/// unit of work: it runs here, this machine's tools answer its calls, and the
/// controller receives the execution record. The relay's 60-second RPC budget
/// is why the sandbox is capped at 50 seconds here; the model's own timeout may
/// be larger, and the error says which limit ended the run.
async fn code_run(state: &Arc<AppState>, params: CodeRunParams) -> Result<Value, RpcFailure> {
    use hook_code::CodeRuntime;

    // The controller clamped these against its own build; a host still clamps
    // them against its own, because a client is not a reason to lift a limit.
    let settings = &state.cfg.engine;
    let limits = hook_code::Limits {
        timeout: Duration::from_millis(params.timeout_ms.clamp(1_000, 50_000)),
        max_output_bytes: params.max_output_bytes.min(settings.max_output_bytes),
        max_output_lines: params.max_output_lines.min(settings.max_output_lines),
        memory_bytes: params.memory_bytes.min(settings.memory_bytes),
        stack_bytes: params.stack_bytes.min(settings.stack_bytes),
        max_host_calls: params.max_host_calls.min(settings.max_host_calls),
    };
    // Where a `cleanup.add` inside this script goes: back over the relay to the
    // machine that sent the script and is running the turn, or a refusal when
    // this script is itself a cleanup step or there is no turn to attach to.
    let cleanup = if params.cleanup {
        crate::cleanup::Route::Running
    } else if !params.origin.trim().is_empty() {
        crate::cleanup::Route::Remote {
            device: params.origin.trim().to_string(),
            instance: params.origin_instance.trim().to_string(),
        }
    } else {
        crate::cleanup::Route::None
    };
    let request = hook_code::RunRequest {
        code: params.code,
        functions: crate::api::paths(),
        limits,
        cancel: hook_code::Cancellation::new(),
    };
    // The controller is watching this chat. Mark it so a child started from
    // this script publishes its agent overview back over the relay; the child's
    // transcript still travels by sync.
    if !params.chat_id.trim().is_empty() {
        mark_remote(state, &params.chat_id);
    }
    let host = crate::engine_turn::remote_host(
        state.clone(),
        params.chat_id,
        params.user_initiated,
        cleanup,
    );
    let execution = hook_code::QuickJsRuntime.run(request, host).await;
    serde_json::to_value(execution)
        .map_err(|error| fail("internal", format!("Could not encode the execution: {error}")))
}

/// A cleanup step a script on this machine registered while the turn runs on
/// another machine: record it on the machine running the turn.
fn cleanup_register(
    state: &Arc<AppState>,
    params: CleanupRegisterParams,
) -> Result<Value, RpcFailure> {
    let mut args = json!({
        "name": params.name,
        "code": params.code,
        "machine": params.machine,
        "machineId": params.machine_id,
        "userInitiated": params.user_initiated,
    });
    if let Some(timeout) = params.timeout_secs {
        args["timeout"] = json!(timeout);
    }
    crate::cleanup::remote_register(state, &params.chat_id, &args)
        .map_err(|error| fail("cleanup_failed", error))
}

/// The pending cleanup steps of a conversation, for a script on this machine.
fn cleanup_list(state: &Arc<AppState>, params: CleanupChatParams) -> Result<Value, RpcFailure> {
    let chat_id = params.chat_id.trim();
    if chat_id.is_empty() {
        return Err(fail("bad_params", "Name a conversation."));
    }
    Ok(crate::cleanup::remote_list(state, chat_id))
}

/// Cancel one pending cleanup step, for a script on this machine.
fn cleanup_remove(
    state: &Arc<AppState>,
    params: CleanupRemoveParams,
) -> Result<Value, RpcFailure> {
    let chat_id = params.chat_id.trim();
    if chat_id.is_empty() {
        return Err(fail("bad_params", "Name a conversation."));
    }
    crate::cleanup::remote_remove(state, chat_id, &params.name)
        .map_err(|error| fail("cleanup_failed", error))
}

/// The browser methods, answered from this machine's queue. Params are the
/// tool's own: `tab`, `offset`, `limit`, `query`, `regex`, `code`, `method`,
/// `params`, `timeout_ms`.
async fn browser(
    state: &Arc<AppState>,
    op: crate::browser::Op,
    params: &Value,
) -> Result<Value, RpcFailure> {
    crate::browser::perform(state, op, params)
        .await
        .map_err(|message| fail("browser_unavailable", message))
}

fn projects(state: &Arc<AppState>) -> Result<Value, RpcFailure> {
    let projects = state
        .projects
        .list(&state.settings.projects_dir())
        .map_err(|error| fail("projects_failed", error))?;
    let items: Vec<Value> = projects
        .iter()
        .map(|project| {
            json!({
                "project": project.name,
                "description": project.description,
                "git": project.is_git,
            })
        })
        .collect();
    Ok(json!({ "projects": items }))
}

fn projects_create(
    state: &Arc<AppState>,
    params: ProjectCreateParams,
) -> Result<Value, RpcFailure> {
    let project = state
        .projects
        .create(&state.settings.projects_dir(), &params.name, &params.description)
        .map_err(|error| fail("project_create_failed", error))?;
    state.sync.wake();
    Ok(json!({
        "project": project.name,
        "description": project.description,
        "git": project.is_git,
    }))
}

/// Delete a project a controller named: the folder here, the account's row
/// through the tombstone, and nothing else. `ProjectsStore::delete` decides
/// whether the folder may go — a folder with work in it is refused and stays.
fn projects_delete(
    state: &Arc<AppState>,
    params: ProjectDeleteParams,
) -> Result<Value, RpcFailure> {
    let project = state
        .projects
        .delete_reference(&state.settings.projects_dir(), params.project.trim())
        .map_err(|error| fail("project_delete_failed", error))?;
    state.sync.project_deleted(&project.id);
    state.sync.wake();
    Ok(json!({
        "deleted": project.name,
        "hint": format!(
            "It is out of the projects list and off the account. Its folder is in that computer's trash for {} days.",
            crate::projects::TRASH_DAYS
        ),
    }))
}

/// What the host's trash holds, for a controller that may want something back.
fn projects_trash(state: &Arc<AppState>) -> Result<Value, RpcFailure> {
    const DAY: i64 = 24 * 60 * 60 * 1000;
    let now = crate::store::now_ms();
    let items: Vec<Value> = state
        .projects
        .trashed()
        .iter()
        .map(|entry| {
            json!({
                "project": entry.name,
                "expiresAt": entry.expires_at,
                "hasFolder": entry.has_folder,
                "daysLeft": ((entry.expires_at - now).max(0) + DAY - 1) / DAY,
            })
        })
        .collect();
    Ok(json!({ "trashed": items }))
}

fn projects_restore(
    state: &Arc<AppState>,
    params: ProjectRestoreParams,
) -> Result<Value, RpcFailure> {
    let restored = state
        .projects
        .restore(&state.settings.projects_dir(), params.project.trim())
        .map_err(|error| fail("project_restore_failed", error))?;
    state.sync.project_restored(&restored.project.id);
    state.sync.wake();
    Ok(json!({
        "restored": restored.project.name,
        "fromTrash": restored.from_trash,
    }))
}

fn project_folder(state: &Arc<AppState>, reference: &str) -> Result<PathBuf, RpcFailure> {
    if reference.is_empty()
        || Path::new(reference).is_absolute()
        || reference.contains('/')
        || reference.contains('\\')
        || reference.contains(':')
        || reference == ".."
    {
        return Err(fail(
            "bad_params",
            "Name a project, not a path on this machine.",
        ));
    }
    let root = state
        .settings
        .projects_dir()
        .canonicalize()
        .map_err(|error| fail("projects_failed", error.to_string()))?;
    let path = state
        .projects
        .resolve(&root, reference)
        .map_err(|error| fail("unknown_project", error))?;
    let canonical = path
        .canonicalize()
        .map_err(|error| fail("unknown_project", error.to_string()))?;
    if !canonical.starts_with(&root) || !canonical.is_dir() {
        return Err(fail(
            "unknown_project",
            "That project is not inside this machine's projects folder.",
        ));
    }
    Ok(canonical)
}

// ── folders ────────────────────────────────────────────────────────────
//
// A controller may start a direct chat in a folder that is not one of the
// account's projects — the same freedom the local picker has. It cannot guess
// a path from another machine, so it walks this one level at a time. The
// answer is directory names and paths only: never a file's contents.

/// How many folders one level returns before it stops and says so.
const MAX_FOLDERS: usize = 400;

/// A full path on this machine. A bare name is refused: it would mean a
/// different folder on every device the account signs in on.
fn folder_path(raw: &str) -> Result<PathBuf, RpcFailure> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(fail("bad_params", "Name a folder on this machine."));
    }
    if raw.len() > 4096 {
        return Err(fail("bad_params", "That path is too long."));
    }
    if !Path::new(raw).is_absolute() {
        return Err(fail("bad_params", "Send the folder's full path."));
    }
    let path = PathBuf::from(raw).canonicalize().map_err(|_| {
        fail(
            "unknown_folder",
            format!("\"{raw}\" is not a folder on this machine."),
        )
    })?;
    if !path.is_dir() {
        return Err(fail(
            "unknown_folder",
            format!("\"{raw}\" is not a folder on this machine."),
        ));
    }
    Ok(PathBuf::from(crate::store::strip_verbatim(path)))
}

/// One level of this machine's folders: the places to start from, or what is
/// inside `path`. Directories only, and never a file's contents.
///
/// Shared by the `folders.browse` RPC the folder picker walks and the chat
/// agent's `list_folders`, so the window and the agent see the same folders in
/// the same shape — including the starred ones a person put there.
pub(crate) fn folders_browse(state: &AppState, path: Option<&str>) -> Result<Value, RpcFailure> {
    let starred = state.settings.pinned_folders();
    let pinned: HashSet<String> = starred.iter().cloned().collect();
    match path.map(str::trim).filter(|path| !path.is_empty()) {
        Some(path) => folder_listing(path, &pinned),
        None => Ok(json!({
            "path": null,
            "parent": null,
            "entries": starting_points(
                &starred,
                home_dir(),
                state.settings.projects_dir(),
            ),
            "truncated": false,
        })),
    }
}

/// Star or unstar a folder on this machine. A star is a shortcut in the
/// controller's picker, so the answer is the machine's whole list: the caller
/// can redraw without asking for the root level again.
fn folders_pin(state: &Arc<AppState>, params: PinParams) -> Result<Value, RpcFailure> {
    let list = if params.pinned {
        // Only a folder this machine can see is worth a shortcut.
        let path = folder_path(&params.path)?;
        state
            .settings
            .set_pinned_folder(&path.to_string_lossy(), true)
    } else {
        // Unstarring does not need the folder to exist: a drive that is not
        // mounted still has to be removable from the list.
        state.settings.set_pinned_folder(&params.path, false)
    }
    .map_err(|error| fail("pin_failed", error))?;
    Ok(json!({ "pinned": list }))
}

/// Where browsing starts: the folders starred on this machine first, then home,
/// the projects folder and the drives. A place that is already starred is
/// listed once, in the pinned half, so the same folder never appears twice.
fn starting_points(starred: &[String], home: Option<PathBuf>, projects: PathBuf) -> Vec<Value> {
    let pinned: HashSet<String> = starred.iter().cloned().collect();
    let places = places(home, projects);
    let mut entries: Vec<Value> = Vec::new();
    for path in starred {
        let folder = PathBuf::from(path);
        // A starred folder can sit on a drive that is not mounted right now.
        // It stays starred and simply waits until it is back.
        if !folder.is_dir() {
            continue;
        }
        // A starred place keeps the name the picker already gave it, so Home
        // does not reappear as the folder it happens to live in.
        let name = places
            .iter()
            .find(|place| {
                place["path"]
                    .as_str()
                    .map(|known| crate::settings::same_path(known, path))
                    .unwrap_or(false)
            })
            .and_then(|place| place["name"].as_str().map(str::to_string))
            .or_else(|| {
                folder
                    .file_name()
                    .map(|name| name.to_string_lossy().to_string())
            })
            .unwrap_or_else(|| path.clone());
        entries.push(json!({ "name": name, "path": path, "pinned": true }));
    }
    for place in places {
        let already = place["path"]
            .as_str()
            .map(|path| is_pinned(&pinned, path))
            .unwrap_or(false);
        if !already {
            entries.push(place);
        }
    }
    entries
}

fn is_pinned(pinned: &HashSet<String>, path: &str) -> bool {
    pinned
        .iter()
        .any(|entry| crate::settings::same_path(entry, path))
}

/// One level of a folder: its subfolders, the way back up, and the path itself
/// so the controller never has to build one. Each entry says whether this
/// machine has it starred, which is what the picker's star shows.
fn folder_listing(raw: &str, pinned: &HashSet<String>) -> Result<Value, RpcFailure> {
    let path = folder_path(raw)?;
    let mut entries: Vec<Value> = Vec::new();
    let mut truncated = false;
    let read = std::fs::read_dir(&path)
        .map_err(|error| fail("folder_unreadable", format!("Could not read it: {error}")))?;
    for entry in read.flatten() {
        let child = entry.path();
        // Follows a link: a folder that opens in Explorer is a folder the
        // agent can start in.
        if !child.is_dir() {
            continue;
        }
        // Folders only, so a level full of files still lists every folder in
        // it: the cap counts what the answer carries, not what was scanned.
        if entries.len() >= MAX_FOLDERS {
            truncated = true;
            break;
        }
        let child = crate::store::strip_verbatim(&child).to_string_lossy().to_string();
        entries.push(json!({
            "name": entry.file_name().to_string_lossy(),
            "path": child,
            "pinned": is_pinned(pinned, &child),
        }));
    }
    entries.sort_by_key(|entry| {
        entry["name"]
            .as_str()
            .unwrap_or_default()
            .to_lowercase()
    });
    let parent = path
        .parent()
        .map(|parent| crate::store::strip_verbatim(parent).to_string_lossy().to_string());
    Ok(json!({
        "path": crate::store::strip_verbatim(&path).to_string_lossy(),
        "parent": parent,
        "entries": entries,
        "truncated": truncated,
    }))
}

/// Where browsing starts. A controller that has never seen this machine begins
/// at its home, its projects folder and its drives, then walks down from there.
fn places(home: Option<PathBuf>, projects: PathBuf) -> Vec<Value> {
    let mut places = Vec::new();
    if let Some(home) = home {
        places.push(place("Home", &home));
    }
    if projects.is_dir() {
        places.push(place("Projects", &projects));
    }
    #[cfg(windows)]
    places.extend(drives(std::time::Duration::from_millis(1200)));
    places
}

fn place(name: &str, path: &Path) -> Value {
    json!({
        "name": name,
        "path": crate::store::strip_verbatim(path).to_string_lossy(),
        "pinned": false,
    })
}

fn home_dir() -> Option<PathBuf> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
}

/// The drive letters that answer, probed on their own thread: a mapped drive
/// that is disconnected can block for seconds, and the window should not wait
/// for it. A missing letter answers instantly, so this is only slow when the
/// machine really does have a drive that went away.
#[cfg(windows)]
fn drives(budget: std::time::Duration) -> Vec<Value> {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let (tx, rx) = mpsc::channel::<Value>();
    std::thread::spawn(move || {
        for letter in b'A'..=b'Z' {
            let name = format!("{}:", letter as char);
            let root = PathBuf::from(format!("{name}\\"));
            if root.is_dir() && tx.send(place(&name, &root)).is_err() {
                return;
            }
        }
    });
    let deadline = Instant::now() + budget;
    let mut found = Vec::new();
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left == Duration::ZERO {
            break;
        }
        match rx.recv_timeout(left) {
            Ok(drive) => found.push(drive),
            Err(_) => break,
        }
    }
    found
}

/// Remember that this chat is being watched from another device, so its live
/// turn and agent events are mirrored to the relay.
pub fn mark_remote(state: &AppState, chat_id: &str) {
    if let Ok(mut chats) = state.remote_chats.lock() {
        chats.insert(chat_id.to_string());
    }
}

pub fn is_remote(state: &AppState, chat_id: &str) -> bool {
    state
        .remote_chats
        .lock()
        .map(|chats| chats.contains(chat_id))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hook-folders-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("alpha").join("nested")).unwrap();
        std::fs::create_dir_all(dir.join("beta")).unwrap();
        std::fs::write(dir.join("notes.txt"), "x").unwrap();
        dir
    }

    #[test]
    fn a_folder_must_be_a_full_path() {
        assert_eq!(folder_path("alpha").unwrap_err().code, "bad_params");
        assert_eq!(folder_path("  ").unwrap_err().code, "bad_params");
        assert_eq!(folder_path("..").unwrap_err().code, "bad_params");
    }

    #[test]
    fn a_file_is_not_a_folder() {
        let dir = scratch();
        let file = dir.join("notes.txt");
        assert_eq!(
            folder_path(&file.to_string_lossy()).unwrap_err().code,
            "unknown_folder"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_picked_folder_is_not_verbatim() {
        let dir = scratch();
        let resolved = folder_path(&dir.to_string_lossy()).unwrap();
        assert!(!resolved.to_string_lossy().starts_with(r"\?\"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_listing_holds_folders_only_and_in_order() {
        let dir = scratch();
        // A star is stored the way the pin RPC stores it: the folder it resolves
        // to, which is the path a listing hands out. Building it from `dir`
        // directly would be the un-canonical path, and on Linux the temp dir can
        // be a link (`/tmp` on the CI runner), which made this test fail there.
        let pinned: HashSet<String> = [folder_path(&dir.join("beta").to_string_lossy())
            .unwrap()
            .to_string_lossy()
            .to_string()]
        .into();
        let listing = folder_listing(&dir.to_string_lossy(), &pinned).unwrap();
        let names: Vec<&str> = listing["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["name"].as_str().unwrap())
            .collect();
        assert_eq!(names, vec!["alpha", "beta"]);
        // The star travels with the entry, so the picker can draw it.
        assert_eq!(listing["entries"][0]["pinned"], false);
        assert_eq!(listing["entries"][1]["pinned"], true);
        assert_eq!(
            listing["entries"][0]["path"].as_str().unwrap(),
            folder_path(&dir.join("alpha").to_string_lossy())
                .unwrap()
                .to_string_lossy()
        );
        assert_eq!(
            listing["parent"].as_str().unwrap(),
            folder_path(&std::env::temp_dir().to_string_lossy())
                .unwrap()
                .to_string_lossy()
        );
        assert_eq!(listing["truncated"], false);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn browsing_starts_at_the_places_that_exist() {
        let dir = scratch();
        let listed = places(Some(dir.clone()), dir.join("missing"));
        let names: Vec<&str> = listed
            .iter()
            .map(|place| place["name"].as_str().unwrap())
            .collect();
        assert_eq!(names.first(), Some(&"Home"));
        assert!(!names.contains(&"Projects"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_starred_folder_is_a_shortcut_at_the_top_and_a_starred_place_is_listed_once() {
        let dir = scratch();
        let shortcut = folder_path(&dir.join("alpha").to_string_lossy())
            .unwrap()
            .to_string_lossy()
            .to_string();
        let home = folder_path(&dir.to_string_lossy()).unwrap();
        let starred = vec![
            shortcut.clone(),
            home.to_string_lossy().to_string(),
            // A folder on a drive that is not there right now stays starred
            // but is not offered.
            dir.join("unmounted").to_string_lossy().to_string(),
        ];
        let missing = dir.join("unmounted").to_string_lossy().to_string();
        let entries = starting_points(&starred, Some(home.clone()), dir.join("missing"));
        assert_eq!(entries[0]["pinned"], true, "the shortcut comes first");
        assert_eq!(entries[0]["name"], "alpha");
        assert_eq!(entries[0]["path"], shortcut);
        assert_eq!(entries[1]["pinned"], true, "the starred home is next");
        assert_eq!(entries[1]["name"], "Home");
        let home_path = entries[1]["path"].as_str().unwrap().to_string();
        assert_eq!(
            entries
                .iter()
                .filter(|entry| entry["path"].as_str() == Some(home_path.as_str()))
                .count(),
            1,
            "a starred place is listed in the pinned half only"
        );
        assert!(
            !entries
                .iter()
                .any(|entry| entry["path"].as_str() == Some(missing.as_str())),
            "a missing folder is not offered"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    fn message(id: &str, role: &str, status: &str) -> Message {
        let mut message = Message::new(role, id, status);
        message.id = id.into();
        message
    }

    #[test]
    fn the_last_unanswered_user_message_is_the_one_a_busy_turn_should_be_steered() {
        let mut chat = Chat::new();
        chat.messages.push(message("u1", "user", "complete"));
        assert_eq!(
            waiting_user_message(&chat).map(|m| m.id),
            Some("u1".to_string())
        );

        // A reply answers it: nothing is waiting.
        chat.messages.push(message("a1", "assistant", "complete"));
        assert!(waiting_user_message(&chat).is_none());

        // The streaming placeholder is an assistant row too.
        chat.messages.push(message("a2", "assistant", "streaming"));
        assert!(waiting_user_message(&chat).is_none());

        // A newer visible user message after the placeholder is the one.
        chat.messages.push(message("u2", "user", "complete"));
        assert_eq!(
            waiting_user_message(&chat).map(|m| m.id),
            Some("u2".to_string())
        );

        // A hidden user message (a note the reader does not see) is skipped.
        let mut hidden = message("u3", "user", "complete");
        hidden.hidden = true;
        chat.messages.push(hidden);
        assert_eq!(
            waiting_user_message(&chat).map(|m| m.id),
            Some("u2".to_string())
        );

        // A continue frame is the person asking for the rest of a reply, not a
        // new message to steer.
        let mut cont = message("c1", "user", "complete");
        cont.kind = Some(crate::turn::KIND_CONTINUE.to_string());
        chat.messages.push(cont);
        assert!(waiting_user_message(&chat).is_none());
    }

    #[tokio::test]
    async fn turn_start_while_busy_steers_the_waiting_message_into_the_running_turn() {
        let state = crate::state::test_state("turn-start-steer");
        let mut chat = Chat::new();
        let id = chat.meta.id.clone();
        chat.messages.push(message("u1", "user", "complete"));
        chat.messages.push(message("placeholder", "assistant", "streaming"));
        // The message from the other window, synced into this copy while the
        // turn runs: after the placeholder that was streaming at the time.
        let mut sent = message("u2", "user", "complete");
        sent.content = "written from the other window".into();
        chat.messages.push(sent);
        state.store.save(&mut chat).unwrap();

        let inbox = hook_engine::Steer::new();
        let mid = Arc::new(std::sync::Mutex::new(Vec::new()));
        crate::state::lock(&state.steers).insert(
            id.clone(),
            crate::state::TurnSteer {
                steer: inbox.clone(),
                mid: mid.clone(),
            },
        );
        assert!(state.turns.begin(&id), "the turn is running in this process");

        let answer = crate::remote::handle(
            &state,
            "device-other",
            "turn.start",
            json!({ "chatId": id, "from": "device-other" }),
        )
        .await
        .expect("turn.start answers");
        assert_eq!(answer["chatId"], id);
        assert_eq!(answer["started"], true);
        assert_eq!(answer["steered"], true);

        let stored = state.store.load(&id).unwrap();
        assert_eq!(
            stored
                .messages
                .iter()
                .filter(|m| m.id == "u2")
                .count(),
            1,
            "the synced row is not inserted twice"
        );
        assert_eq!(stored.messages.len(), 3);
        assert!(inbox.has_items(), "the running turn's inbox got the message");
        let taken = inbox.take();
        assert_eq!(taken.len(), 1);
        assert!(taken[0].content.contains("written from the other window"));
        assert_eq!(
            *mid.lock().unwrap(),
            vec!["u2".to_string()],
            "the row is named to the turn's pending rows"
        );
    }

    #[tokio::test]
    async fn turn_start_while_busy_with_nothing_waiting_still_answers_busy() {
        let state = crate::state::test_state("turn-start-busy");
        let mut chat = Chat::new();
        let id = chat.meta.id.clone();
        chat.messages.push(message("u1", "user", "complete"));
        chat.messages.push(message("placeholder", "assistant", "streaming"));
        state.store.save(&mut chat).unwrap();
        let inbox = hook_engine::Steer::new();
        crate::state::lock(&state.steers).insert(
            id.clone(),
            crate::state::TurnSteer {
                steer: inbox.clone(),
                mid: Arc::new(std::sync::Mutex::new(Vec::new())),
            },
        );
        assert!(state.turns.begin(&id));

        let error = crate::remote::handle(
            &state,
            "device-other",
            "turn.start",
            json!({ "chatId": id }),
        )
        .await
        .expect_err("nothing to steer and a turn already running");
        assert_eq!(error.code, "busy");
        assert!(!inbox.has_items(), "nothing was pushed to the running turn");
    }

    #[tokio::test]
    async fn jobs_list_answers_the_chats_jobs_in_the_windows_shape() {
        let state = crate::state::test_state("jobs-list");
        let (id, _stop) = crate::jobs::add_test_job(&state, "chat-a", "Checking the thing", true);
        let _other = crate::jobs::add_test_job(&state, "chat-b", "Another chat", true);

        let answer = crate::remote::handle(
            &state,
            "device-other",
            "jobs.list",
            json!({ "chatId": "chat-a" }),
        )
        .await
        .expect("jobs.list answers");
        assert_eq!(answer["chatId"], "chat-a");
        let jobs = answer["jobs"].as_array().expect("a list of jobs");
        assert_eq!(jobs.len(), 1, "only the named chat's jobs");
        assert_eq!(jobs[0]["id"], id);
        assert_eq!(jobs[0]["title"], "Checking the thing");
        assert_eq!(jobs[0]["status"], "running");
        // The answer parses back into the window's own JobView.
        let parsed: Vec<crate::jobs::JobView> =
            serde_json::from_value(answer["jobs"].clone()).expect("JobView deserializes");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, id);
        assert_eq!(parsed[0].chat_id, "chat-a");
    }

    #[tokio::test]
    async fn jobs_list_refuses_a_missing_or_blank_chat() {
        let state = crate::state::test_state("jobs-list-bad");
        let blank = crate::remote::handle(
            &state,
            "device-other",
            "jobs.list",
            json!({ "chatId": "  " }),
        )
        .await
        .expect_err("a blank chat id is refused");
        assert_eq!(blank.code, "bad_params");
        let missing = crate::remote::handle(
            &state,
            "device-other",
            "jobs.list",
            json!({}),
        )
        .await
        .expect_err("a missing chat id is refused");
        assert_eq!(missing.code, "bad_params");
    }

    #[tokio::test]
    async fn jobs_stop_stops_only_a_job_of_the_named_chat() {
        let state = crate::state::test_state("jobs-stop");
        let (id, stop) = crate::jobs::add_test_job(&state, "chat-a", "Running", true);
        let (other_id, other_stop) = crate::jobs::add_test_job(&state, "chat-b", "Other", true);

        let wrong = crate::remote::handle(
            &state,
            "device-other",
            "jobs.stop",
            json!({ "chatId": "chat-b", "jobId": id }),
        )
        .await
        .expect("jobs.stop answers");
        assert_eq!(wrong["stopped"], false);
        assert_eq!(wrong["chatId"], "chat-b");
        assert_eq!(wrong["jobId"], id);
        assert!(!stop.is_cancelled(), "another chat's stop does not reach it");

        let right = crate::remote::handle(
            &state,
            "device-other",
            "jobs.stop",
            json!({ "chatId": "chat-a", "jobId": id }),
        )
        .await
        .expect("jobs.stop answers");
        assert_eq!(right["chatId"], "chat-a");
        assert_eq!(right["jobId"], id);
        assert_eq!(right["stopped"], true);
        assert!(stop.is_cancelled(), "the job's own stop token was pulled");

        // Without a chat id the job is stopped by its id alone.
        let by_id = crate::remote::handle(
            &state,
            "device-other",
            "jobs.stop",
            json!({ "jobId": other_id }),
        )
        .await
        .expect("jobs.stop answers");
        assert_eq!(by_id["stopped"], true);
        assert!(other_stop.is_cancelled());

        let missing = crate::remote::handle(
            &state,
            "device-other",
            "jobs.stop",
            json!({ "chatId": "chat-a", "jobId": "job_nope" }),
        )
        .await
        .expect("jobs.stop answers");
        assert_eq!(missing["stopped"], false);

        let blank = crate::remote::handle(
            &state,
            "device-other",
            "jobs.stop",
            json!({ "chatId": "chat-a", "jobId": " " }),
        )
        .await
        .expect_err("a blank job id is refused");
        assert_eq!(blank.code, "bad_params");
    }

    #[tokio::test]
    async fn jobs_stop_all_counts_only_the_chats_running_jobs() {
        let state = crate::state::test_state("jobs-stop-all");
        let (_one, one) = crate::jobs::add_test_job(&state, "chat-a", "One", true);
        let (_two, two) = crate::jobs::add_test_job(&state, "chat-a", "Two", true);
        let (_done, done) = crate::jobs::add_test_job(&state, "chat-a", "Finished", false);
        let (_other, other) = crate::jobs::add_test_job(&state, "chat-b", "Other", true);

        let answer = crate::remote::handle(
            &state,
            "device-other",
            "jobs.stopAll",
            json!({ "chatId": "chat-a" }),
        )
        .await
        .expect("jobs.stopAll answers");
        assert_eq!(answer["chatId"], "chat-a");
        assert_eq!(answer["stopped"], 2);
        assert!(one.is_cancelled());
        assert!(two.is_cancelled());
        assert!(!done.is_cancelled(), "a finished job had nothing to stop");
        assert!(!other.is_cancelled(), "another chat's job is not touched");

        let none = crate::remote::handle(
            &state,
            "device-other",
            "jobs.stopAll",
            json!({ "chatId": "chat-none" }),
        )
        .await
        .expect("jobs.stopAll answers");
        assert_eq!(none["stopped"], 0);

        let blank = crate::remote::handle(
            &state,
            "device-other",
            "jobs.stopAll",
            json!({ "chatId": "" }),
        )
        .await
        .expect_err("a blank chat id is refused");
        assert_eq!(blank.code, "bad_params");
    }
}
