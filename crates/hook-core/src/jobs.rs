//! Scripts a conversation started in the background.
//!
//! A script that outlives the round that started it — because the model asked
//! for it with `background: true`, because a new message arrived while it was
//! running, or because Stop was pressed — becomes a job: the same execution,
//! still running on the host that started it, with a name, a status, a way to
//! inspect it and a way to stop it. When it finishes, the conversation is woken
//! with its result: right away if a turn is running (the note goes down the same
//! steering channel a new message takes), or as a new turn when the chat is idle.
//!
//! Jobs live in memory only, per conversation: a job is a running script, and a
//! process that ended is not running anything.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use hook_code::{BackgroundSpec, Execution, ExecutionFuture, HostContext, HostError, ScriptErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::state::{lock, AppState};
use crate::store::{now_ms, Message};
use crate::turn;

const RUNNING: &str = "running";
const DONE: &str = "done";
const FAILED: &str = "failed";
const STOPPED: &str = "stopped";

/// The jobs one conversation keeps before the oldest finished one is dropped.
const MAX_JOBS_PER_CHAT: usize = 20;
/// How long `jobs.wait` waits when the call names no timeout, and the ceiling.
const WAIT_DEFAULT_SECS: u64 = 120;
const WAIT_MAX_SECS: u64 = 600;
/// How much of a finished job's output the completion note carries into the
/// conversation. The whole output stays on the job for `jobs.get`.
const NOTE_OUTPUT_BYTES: usize = 16 * 1024;

/// One background job as the window and the model see it.
///
/// `Deserialize` is for the answer another process gave to `jobs.list` over
/// the relay: the window parses the owner's `JobView` rows back into this same
/// shape.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    pub id: String,
    pub chat_id: String,
    pub title: String,
    pub machine: String,
    /// running, done, failed or stopped.
    pub status: String,
    pub started_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<i64>,
    pub duration_ms: u64,
    pub ok: bool,
    /// The script as it was run, for the panel's inspector.
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl JobView {
    /// The same job without its output: what `jobs.list` answers, so a list of
    /// finished jobs does not pour their output into the context.
    fn brief(&self) -> Self {
        let mut view = self.clone();
        view.output = None;
        view
    }
}

struct JobState {
    status: String,
    ok: bool,
    output: Option<String>,
    error: Option<String>,
    finished_at: Option<i64>,
    duration_ms: u64,
}

pub struct JobHandle {
    pub id: String,
    pub chat_id: String,
    pub title: String,
    pub machine: String,
    pub code: String,
    pub started_at: i64,
    /// The script's own stop: cancelled by a jobs.stop, the panel's Stop, or
    /// sign-out — never by the Stop that ends the turn it came from.
    pub stop: hook_code::Cancellation,
    limits: hook_code::Limits,
    context: HostContext,
    state: Mutex<JobState>,
    settled: Condvar,
}

impl JobHandle {
    pub fn view(&self) -> JobView {
        let state = lock(&self.state);
        JobView {
            id: self.id.clone(),
            chat_id: self.chat_id.clone(),
            title: self.title.clone(),
            machine: self.machine.clone(),
            status: state.status.clone(),
            started_at: self.started_at,
            finished_at: state.finished_at,
            duration_ms: state.duration_ms,
            ok: state.ok,
            code: self.code.clone(),
            output: state.output.clone(),
            error: state.error.clone(),
        }
    }

    fn brief(&self) -> JobView {
        self.view().brief()
    }

    fn is_running(&self) -> bool {
        lock(&self.state).status == RUNNING
    }

    /// Wait until the job settles, or the timeout passes. `Some` is the view as
    /// it stands when the wait ends; `None` means it is still running.
    fn wait(&self, timeout: Duration) -> Option<JobView> {
        let deadline = Instant::now() + timeout;
        let mut state = lock(&self.state);
        loop {
            if state.status != RUNNING {
                break;
            }
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let left = deadline.saturating_duration_since(now).min(Duration::from_millis(50));
            let (next, _) = self
                .settled
                .wait_timeout(state, left)
                .unwrap_or_else(|error| error.into_inner());
            state = next;
        }
        drop(state);
        Some(self.view())
    }
}

/// The background jobs of this process, and the chats waiting for a note.
#[derive(Default)]
pub struct JobBoard {
    jobs: Mutex<HashMap<String, Arc<JobHandle>>>,
    /// Chats whose finished job wrote a note while a turn was running but could
    /// not be steered into it. The note is in the chat; the chat is kicked when
    /// the turn ends.
    pending_wake: Mutex<HashSet<String>>,
}

impl JobBoard {
    fn for_chat(&self, chat_id: &str) -> Vec<Arc<JobHandle>> {
        let jobs = lock(&self.jobs);
        let mut list: Vec<Arc<JobHandle>> = jobs
            .values()
            .filter(|job| job.chat_id == chat_id)
            .cloned()
            .collect();
        list.sort_by_key(|job| job.started_at);
        list
    }

    /// Every job of one conversation, oldest first.
    pub fn views(&self, chat_id: &str) -> Vec<JobView> {
        self.for_chat(chat_id).iter().map(|job| job.view()).collect()
    }

    fn briefs(&self, chat_id: &str) -> Vec<JobView> {
        self.for_chat(chat_id).iter().map(|job| job.brief()).collect()
    }

    fn get(&self, id: &str) -> Option<Arc<JobHandle>> {
        lock(&self.jobs).get(id).cloned()
    }
}

/// Start one script off the turn. Returns the job's id at once.
pub fn start(
    state: &Arc<AppState>,
    chat_id: String,
    spec: BackgroundSpec,
    run: ExecutionFuture,
    stop: hook_code::Cancellation,
    context: HostContext,
) -> String {
    let started_at = now_ms();
    let id = new_id(state);
    let job = Arc::new(JobHandle {
        id: id.clone(),
        chat_id: chat_id.clone(),
        title: spec.title,
        machine: spec.machine,
        code: spec.code,
        started_at,
        stop,
        limits: spec.limits,
        context,
        state: Mutex::new(JobState {
            status: RUNNING.into(),
            ok: false,
            output: None,
            error: None,
            finished_at: None,
            duration_ms: 0,
        }),
        settled: Condvar::new(),
    });
    lock(&state.jobs.jobs).insert(id.clone(), job.clone());
    trim(state, &chat_id);
    emit(state, &chat_id);

    let task_state = state.clone();
    let task_job = job.clone();
    crate::rt::spawn(async move {
        use futures_util::FutureExt;
        let outcome = std::panic::AssertUnwindSafe(run).catch_unwind().await;
        let execution = match outcome {
            Ok(execution) => execution,
            Err(_) => Execution::internal("The background script stopped unexpectedly."),
        };
        finish(&task_state, &task_job, execution);
    });
    id
}

fn new_id(state: &AppState) -> String {
    loop {
        let id = format!("job_{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
        if !lock(&state.jobs.jobs).contains_key(&id) {
            return id;
        }
    }
}

/// A job put on the board without running a script: a test-only way to have a
/// job to list or stop (`running` false is a job that already finished). The
/// stop token it returns is the one `jobs::stop` cancels.
#[cfg(test)]
pub(crate) fn add_test_job(
    state: &Arc<AppState>,
    chat_id: &str,
    title: &str,
    running: bool,
) -> (String, hook_code::Cancellation) {
    let started_at = now_ms();
    let stop = hook_code::Cancellation::new();
    let id = new_id(state);
    let job = Arc::new(JobHandle {
        id: id.clone(),
        chat_id: chat_id.to_string(),
        title: title.to_string(),
        machine: "Test machine".into(),
        code: "return 1".into(),
        started_at,
        stop: stop.clone(),
        limits: hook_code::Limits::default(),
        context: HostContext::default(),
        state: Mutex::new(JobState {
            status: if running { RUNNING } else { DONE }.into(),
            ok: !running,
            output: (!running).then(|| "done\n".to_string()),
            error: None,
            finished_at: (!running).then_some(started_at),
            duration_ms: 0,
        }),
        settled: Condvar::new(),
    });
    lock(&state.jobs.jobs).insert(id.clone(), job);
    (id, stop)
}

/// Drop the oldest finished jobs of a chat once it holds more than it needs.
fn trim(state: &AppState, chat_id: &str) {
    let mut jobs = lock(&state.jobs.jobs);
    let mut mine: Vec<(i64, String, bool)> = jobs
        .values()
        .filter(|job| job.chat_id == chat_id)
        .map(|job| (job.started_at, job.id.clone(), job.is_running()))
        .collect();
    if mine.len() <= MAX_JOBS_PER_CHAT {
        return;
    }
    mine.sort_by_key(|(started, _, _)| *started);
    let mut over = mine.len() - MAX_JOBS_PER_CHAT;
    for (_, id, running) in mine {
        if over == 0 {
            break;
        }
        if running {
            continue;
        }
        jobs.remove(&id);
        over -= 1;
    }
}

/// The job ended (or was stopped): record what it did and tell the conversation.
fn finish(state: &Arc<AppState>, job: &Arc<JobHandle>, execution: Execution) {
    let context = execution.context.clone().unwrap_or_else(|| job.context.clone());
    let output = hook_engine::format_execution(&execution, &job.limits, &context);
    let cancelled = execution
        .error
        .as_ref()
        .is_some_and(|error| error.kind == ScriptErrorKind::Cancelled);
    let ok = !execution.is_error();
    let (status, error) = if ok {
        (DONE, None)
    } else if cancelled {
        (STOPPED, Some("Stopped.".to_string()))
    } else {
        (
            FAILED,
            execution.error.as_ref().map(|error| error.message.clone()),
        )
    };
    let now = now_ms();
    {
        let mut current = lock(&job.state);
        if current.status != RUNNING {
            return;
        }
        current.status = status.into();
        current.ok = ok;
        current.output = Some(output.clone());
        current.error = error.clone();
        current.finished_at = Some(now);
        current.duration_ms = (now - job.started_at).max(0) as u64;
    }
    job.settled.notify_all();
    emit(state, &job.chat_id);
    deliver(state, job, &output, status, error.as_deref());
    // A background script may have registered cleanup after its turn ended.
    // The step belongs to that change, so it runs now that the job is over —
    // unless a newer turn is running, whose own end will run it.
    if !state.turns.is_busy(&job.chat_id) {
        crate::cleanup::finish_turn(state, &job.chat_id);
    }
}

/// Tell the window the chat's job list as it now stands.
fn emit(state: &AppState, chat_id: &str) {
    let jobs = state.jobs.views(chat_id);
    turn::emit(state, chat_id, turn::StreamEvent::Jobs { jobs });
}

/// The note a finished job leaves in the conversation.
fn note(job: &JobHandle, output: &str, status: &str, error: Option<&str>, duration_ms: u64) -> String {
    let what = match status {
        DONE => "finished",
        STOPPED => "was stopped",
        _ => "failed",
    };
    let seconds = (duration_ms as f64) / 1000.0;
    let mut text = format!(
        "[Background job {} \"{}\" on {} {what} after {seconds:.1}s.]\n",
        job.id, job.title, job.machine
    );
    text.push_str(&clip(output.trim_end(), NOTE_OUTPUT_BYTES));
    if status == FAILED {
        if let Some(error) = error {
            if !error.trim().is_empty() && !output.contains(error.trim()) {
                text.push_str(&format!("\n{error}"));
            }
        }
    }
    text
        .push_str("\nCarry on with what the user asked; the note is the result of the script that ran in the background. Use jobs.wait, jobs.get or jobs.list if you need it again.");
    text
}

fn clip(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!(
        "{}…\n[output clipped: the whole output is on the job — read it with jobs.get]",
        &text[..end]
    )
}

/// Wake the conversation a finished job belongs to: through the running turn's
/// steering channel when there is one, or as a new turn when the chat is idle.
fn deliver(state: &Arc<AppState>, job: &Arc<JobHandle>, output: &str, status: &str, error: Option<&str>) {
    let text = note(job, output, status, error, job.view().duration_ms);
    let mut message = Message::new("system", &text, "complete");
    message.hidden = true;
    let chat_id = job.chat_id.clone();

    // A turn is running here: the note goes down the same channel a new message
    // takes, so the engine hears about it at once instead of at the end.
    match crate::engine_turn::steer(state, &chat_id, message.clone()) {
        Ok(true) => return,
        Ok(false) => {}
        Err(error) => {
            turn::trace(&format!("a background job note could not be steered in: {error}"));
        }
    }

    // No inbox to steer into: the note is an ordinary hidden message in the
    // chat, and the chat is woken — now when it is idle, after the running turn
    // when it is not.
    if state.store.update(&chat_id, |chat| {
        chat.messages.push(message);
        chat.meta.updated_at = now_ms();
    }).is_err() {
        return;
    }
    state.sync.wake();
    if state.turns.is_busy(&chat_id) || state.turns.is_queued(&chat_id) {
        lock(&state.jobs.pending_wake).insert(chat_id);
    } else {
        crate::turn::kick(state.clone(), chat_id);
    }
}

/// A chat's turn just ended: a job note that could not be steered in is
/// answered now, once the chat is free.
pub fn parent_turn_finished(state: &Arc<AppState>, chat_id: &str) {
    if state.turns.is_busy(chat_id) || state.turns.is_queued(chat_id) {
        return;
    }
    let due = lock(&state.jobs.pending_wake).remove(chat_id);
    if due {
        crate::turn::kick(state.clone(), chat_id.to_string());
    }
}

/// Stop one job of a conversation (the panel's Stop, or `jobs.stop`).
pub fn stop(state: &Arc<AppState>, chat_id: Option<&str>, id: &str) -> bool {
    let Some(job) = state.jobs.get(id) else {
        return false;
    };
    if let Some(chat_id) = chat_id {
        if job.chat_id != chat_id {
            return false;
        }
    }
    job.stop.cancel();
    true
}

/// Stop every running job of a conversation (the panel's Stop all).
pub fn stop_all(state: &Arc<AppState>, chat_id: &str) -> usize {
    let running: Vec<Arc<JobHandle>> = state
        .jobs
        .for_chat(chat_id)
        .into_iter()
        .filter(|job| job.is_running())
        .collect();
    for job in &running {
        job.stop.cancel();
    }
    running.len()
}

/// Cancel every running job of the process (sign-out, account revocation).
pub fn cancel_all(state: &AppState) {
    let jobs = lock(&state.jobs.jobs);
    for job in jobs.values() {
        if job.is_running() {
            job.stop.cancel();
        }
    }
}

/// Drop a conversation's jobs when the conversation is deleted.
pub fn remove_chat(state: &AppState, chat_id: &str) {
    let mut jobs = lock(&state.jobs.jobs);
    let ids: Vec<String> = jobs
        .values()
        .filter(|job| job.chat_id == chat_id)
        .map(|job| job.id.clone())
        .collect();
    for id in ids {
        if let Some(job) = jobs.remove(&id) {
            job.stop.cancel();
        }
    }
    lock(&state.jobs.pending_wake).remove(chat_id);
}

fn wait_seconds(args: &Value) -> Duration {
    let seconds = args
        .get("timeout")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 1.0)
        .map(|value| value.min(WAIT_MAX_SECS as f64))
        .unwrap_or(WAIT_DEFAULT_SECS as f64);
    Duration::from_secs_f64(seconds)
}

fn job_id(args: &Value) -> Result<String, HostError> {
    let id = args
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| {
            HostError::invalid("\"`id` is required: the job id, e.g. \"job_1a2b3c4d\".")
        })?;
    Ok(id.to_string())
}

fn owned(state: &AppState, chat_id: &str, id: &str) -> Result<Arc<JobHandle>, HostError> {
    match state.jobs.get(id) {
        Some(job) if job.chat_id == chat_id => Ok(job),
        Some(_) => Err(HostError::invalid(format!(
            "`{id}` is not a job of this conversation. jobs.list() has this conversation's jobs."
        ))),
        None => {
            let known: Vec<String> = state
                .jobs
                .briefs(chat_id)
                .into_iter()
                .map(|job| job.id)
                .collect();
            Err(HostError::invalid(format!(
                "There is no job called `{id}` in this conversation. {}",
                if known.is_empty() {
                    "No script has been run in the background here.".to_string()
                } else {
                    format!("The jobs here are: {}.", known.join(", "))
                }
            )))
        }
    }
}

/// One `jobs.*` call from inside a script. `stop` is the calling script's own
/// stop signal, so a long `jobs.wait` can be interrupted when that script is.
pub fn call(
    state: &Arc<AppState>,
    chat_id: &str,
    path: &str,
    args: &Value,
    stop: &hook_code::Cancellation,
) -> Result<Value, HostError> {
    match path {
        "jobs.list" => {
            let jobs: Vec<Value> = state
                .jobs
                .briefs(chat_id)
                .into_iter()
                .map(|view| serde_json::to_value(view).unwrap_or(Value::Null))
                .collect();
            Ok(json!({
                "jobs": jobs,
                "note": if jobs.is_empty() {
                    "No background jobs in this conversation yet."
                } else {
                    "jobs.get({ id }) reads one job with its output; jobs.wait({ id }) waits for a running one."
                }
            }))
        }
        "jobs.get" => {
            let id = job_id(args)?;
            let job = owned(state, chat_id, &id)?;
            serde_json::to_value(job.view())
                .map_err(|error| HostError::failed(format!("The job could not be read: {error}")).at(path))
        }
        "jobs.wait" => {
            let id = job_id(args)?;
            let job = owned(state, chat_id, &id)?;
            let wait = wait_seconds(args);
            let deadline = Instant::now() + wait;
            loop {
                if stop.is_cancelled() {
                    return Err(HostError::cancelled().at(path));
                }
                let left = deadline.saturating_duration_since(Instant::now());
                if let Some(view) = job.wait(left.min(Duration::from_millis(250))) {
                    let mut value = serde_json::to_value(view).unwrap_or(Value::Null);
                    if let Some(object) = value.as_object_mut() {
                        object.insert("waited".into(), Value::Bool(true));
                    }
                    return Ok(value);
                }
                if Instant::now() >= deadline {
                    let mut value = serde_json::to_value(job.view()).unwrap_or(Value::Null);
                    if let Some(object) = value.as_object_mut() {
                        object.insert(
                            "note".into(),
                            Value::String(format!(
                                "Still running after {}s. Wait again with jobs.wait, check jobs.list, or stop it with jobs.stop.",
                                wait.as_secs()
                            )),
                        );
                    }
                    return Ok(value);
                }
            }
        }
        "jobs.stop" => {
            let id = job_id(args)?;
            let job = owned(state, chat_id, &id)?;
            let was_running = job.is_running();
            job.stop.cancel();
            Ok(json!({
                "id": job.id,
                "stopped": was_running,
                "note": if was_running {
                    "The job was told to stop; its status becomes stopped when the script ends."
                } else {
                    "The job had already finished."
                }
            }))
        }
        other => Err(HostError::unavailable(format!(
            "`{other}` is not a jobs function."
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(status: &str, started: i64) -> JobView {
        JobView {
            id: "job_1".into(),
            chat_id: "chat".into(),
            title: "Checking the thing".into(),
            machine: "Ben's laptop".into(),
            status: status.into(),
            started_at: started,
            finished_at: None,
            duration_ms: 0,
            ok: false,
            code: "return 1".into(),
            output: Some("one".into()),
            error: None,
        }
    }

    #[test]
    fn a_brief_view_drops_the_output() {
        let full = view(DONE, 1);
        assert!(full.output.is_some());
        assert!(full.brief().output.is_none());
        assert_eq!(full.brief().title, full.title);
    }

    #[test]
    fn a_note_names_the_job_and_what_it_did() {
        let state = JobHandle {
            id: "job_abc".into(),
            chat_id: "chat".into(),
            title: "Reading the log".into(),
            machine: "BMO".into(),
            code: "return 1".into(),
            started_at: 0,
            stop: hook_code::Cancellation::new(),
            limits: hook_code::Limits::default(),
            context: HostContext::default(),
            state: Mutex::new(JobState {
                status: DONE.into(),
                ok: true,
                output: None,
                error: None,
                finished_at: None,
                duration_ms: 0,
            }),
            settled: Condvar::new(),
        };
        let text = note(&state, "hello\n", DONE, None, 1_500);
        assert!(text.starts_with("[Background job job_abc \"Reading the log\" on BMO finished after 1.5s.]"), "{text}");
        assert!(text.contains("hello"));
        let failed = note(&state, "boom\n", FAILED, Some("boom"), 50);
        assert!(failed.contains("failed"), "{failed}");
        let stopped = note(&state, "cancel", STOPPED, None, 10);
        assert!(stopped.contains("was stopped"), "{stopped}");
    }

    #[test]
    fn a_wait_returns_when_the_job_settles_and_times_out_otherwise() {
        let job = std::sync::Arc::new(JobHandle {
            id: "job_wait".into(),
            chat_id: "chat".into(),
            title: "Waiting".into(),
            machine: "BMO".into(),
            code: "return 1".into(),
            started_at: 0,
            stop: hook_code::Cancellation::new(),
            limits: hook_code::Limits::default(),
            context: HostContext::default(),
            state: Mutex::new(JobState {
                status: RUNNING.into(),
                ok: false,
                output: None,
                error: None,
                finished_at: None,
                duration_ms: 0,
            }),
            settled: Condvar::new(),
        });
        // Still running: the short wait gives up and returns None.
        assert!(job.wait(Duration::from_millis(30)).is_none());
        let setter = job.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(40));
            {
                let mut state = lock(&setter.state);
                state.status = DONE.into();
                state.ok = true;
                state.output = Some("done\n".into());
                state.duration_ms = 42;
            }
            setter.settled.notify_all();
        });
        let view = job.wait(Duration::from_secs(2)).expect("the job settled");
        assert_eq!(view.status, DONE);
        assert!(view.ok);
        assert_eq!(view.output.as_deref(), Some("done\n"));
        assert_eq!(view.duration_ms, 42);
    }

    #[test]
    fn a_long_output_is_clipped_in_the_note() {
        let big = "x".repeat(NOTE_OUTPUT_BYTES + 100);
        let clipped = clip(&big, NOTE_OUTPUT_BYTES);
        assert!(clipped.len() < big.len() + 100);
        assert!(clipped.contains("jobs.get"), "{clipped}");
    }
}
