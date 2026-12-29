//! Cleanup code a turn registers and the machine runs when the turn ends.
//!
//! An agent changes a machine to test something — a window marked always-on-top,
//! a temporary folder, a process it started — and the change outlives the turn
//! unless something puts it back. Waiting for the agent to remember is not
//! enough: the turn can end first (Stop, an error, a new message, closing the
//! app). So the agent registers the undo inside the same `execute_code` script
//! with `cleanup.add({ name, code })` (or `fn`), and the board below keeps it
//! until the turn ends.
//!
//! The steps live on the machine running the turn (this process's data folder),
//! whatever machine a script that registered them ran on: a script on another
//! machine reaches this board over the relay (`cleanup.register`). When the
//! turn ends every pending step of that conversation runs, last-registered
//! first, on the machine it was registered from — locally in this process, or
//! over the same `code.run` relay call the turn used. Each step runs once, with
//! its own timeout; one failing does not stop the rest. The transcript gets a
//! hidden system note saying what ran and what each step returned.
//!
//! The board is a small JSON file in the product's data folder, so a process
//! that quits before the turn ends leaves the steps on disk: the next start
//! runs what is left (or says it could not, on the conversation) instead of
//! leaving the machine dirty without a word.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use hook_code::{Execution, HostError, ScriptErrorKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::state::AppState;
use crate::store::Message;

/// Seconds a cleanup step may run when it names no timeout.
pub const DEFAULT_TIMEOUT_SECS: u64 = 20;
/// The longest a cleanup step may run, whatever it asked for.
pub const MAX_TIMEOUT_SECS: u64 = 120;
/// The most script text one step may carry.
const MAX_CODE_BYTES: usize = 128 * 1024;
/// How much of a step's output the transcript note keeps.
const MAX_OUTPUT_CHARS: usize = 600;

/// Where a host's `cleanup.*` calls are answered.
#[derive(Clone, Debug)]
pub enum Route {
    /// A turn running in this process: steps go on this process's board.
    Local,
    /// A script running on another machine for a turn in this process; every
    /// cleanup call is forwarded over the relay to the machine running the turn.
    Remote { device: String, instance: String },
    /// Cleanup code itself: it runs after the turn and cannot register, list or
    /// cancel cleanup.
    Running,
    /// No turn context (an older controller): cleanup is not available.
    None,
}

/// One registered cleanup step, as it is kept on disk.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub id: String,
    pub chat_id: String,
    pub name: String,
    pub code: String,
    /// The name of the machine the step runs on, for the transcript note.
    pub machine: String,
    /// The relay device id when the step was registered on another machine.
    /// `None` means this process's own machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
    pub timeout_secs: u64,
    #[serde(default)]
    pub user_initiated: bool,
    pub registered_at: i64,
}

/// What one step did.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StepResult {
    pub name: String,
    pub machine: String,
    /// done | failed | timeout | not_run
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    pub duration_ms: u64,
}

/// The pending cleanup steps of every conversation, and the file they live in.
pub struct CleanupBoard {
    path: PathBuf,
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    loaded: bool,
    /// Every step that has not completed yet, in registration order.
    steps: Vec<Step>,
    /// Ids being run right now, so a second turn end cannot claim them again.
    claimed: HashSet<String>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|error| error.into_inner())
}

impl CleanupBoard {
    /// `root` is the product's data folder, the same one the chat store uses.
    pub fn new(root: &Path) -> Self {
        Self {
            path: root.join("cleanup.json"),
            inner: Mutex::new(Inner::default()),
        }
    }

    fn load_locked(&self, inner: &mut Inner) {
        if inner.loaded {
            return;
        }
        inner.loaded = true;
        let raw = match std::fs::read(&self.path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(error) => {
                eprintln!("hook: could not read the cleanup file: {error}");
                return;
            }
        };
        let doc: Value = match serde_json::from_slice(&raw) {
            Ok(doc) => doc,
            Err(error) => {
                eprintln!("hook: the cleanup file is not valid JSON: {error}");
                return;
            }
        };
        if let Some(steps) = doc.get("steps").and_then(Value::as_array) {
            for value in steps {
                if let Ok(step) = serde_json::from_value::<Step>(value.clone()) {
                    inner.steps.push(step);
                }
            }
        }
    }

    fn save_locked(&self, inner: &Inner) -> Result<(), String> {
        let bytes = serde_json::to_vec(&json!({ "steps": inner.steps }))
            .map_err(|error| format!("Could not encode the cleanup steps: {error}"))?;
        crate::store::write_atomic(&self.path, &bytes)
            .map_err(|error| format!("Could not save the cleanup steps: {error}"))
    }

    /// Add a step. A pending step of the same conversation with the same name is
    /// replaced, so a script that retries its own registration leaves one step.
    /// Answers the conversation's pending steps, last-registered first.
    pub fn register(&self, step: Step) -> Result<Vec<Step>, String> {
        let mut inner = lock(&self.inner);
        self.load_locked(&mut inner);
        let chat_id = step.chat_id.clone();
        let claimed = inner.claimed.clone();
        inner.steps.retain(|existing| {
            !(existing.chat_id == step.chat_id
                && existing.name == step.name
                && !claimed.contains(&existing.id))
        });
        inner.steps.push(step);
        self.save_locked(&inner)?;
        Ok(pending_locked(&inner, &chat_id))
    }

    /// The conversation's pending steps, last-registered first (the order they
    /// will run in).
    pub fn pending(&self, chat_id: &str) -> Vec<Step> {
        let mut inner = lock(&self.inner);
        self.load_locked(&mut inner);
        pending_locked(&inner, chat_id)
    }

    /// Cancel one pending step by name. Answers the step and what is still
    /// pending.
    pub fn remove(&self, chat_id: &str, name: &str) -> Result<(Step, Vec<Step>), String> {
        let mut inner = lock(&self.inner);
        self.load_locked(&mut inner);
        let claimed = inner.claimed.clone();
        let position = inner.steps.iter().rposition(|step| {
            step.chat_id == chat_id && step.name == name && !claimed.contains(&step.id)
        });
        match position {
            Some(index) => {
                let step = inner.steps.remove(index);
                self.save_locked(&inner)?;
                let pending = pending_locked(&inner, chat_id);
                Ok((step, pending))
            }
            None => {
                let known: Vec<String> = pending_locked(&inner, chat_id)
                    .into_iter()
                    .map(|step| step.name)
                    .collect();
                Err(format!(
                    "No pending cleanup step called `{name}` in this conversation. {}",
                    if known.is_empty() {
                        "No cleanup step is pending.".to_string()
                    } else {
                        format!("Pending: {}.", known.join(", "))
                    }
                ))
            }
        }
    }

    /// Claim the conversation's pending steps to run now, last-registered
    /// first. Claimed steps stay on disk until [`CleanupBoard::complete`], so a
    /// process that dies mid-run runs them again at the next start.
    pub fn claim(&self, chat_id: &str) -> Vec<Step> {
        let mut inner = lock(&self.inner);
        self.load_locked(&mut inner);
        let out: Vec<Step> = inner
            .steps
            .iter()
            .rev()
            .filter(|step| step.chat_id == chat_id && !inner.claimed.contains(&step.id))
            .cloned()
            .collect();
        for step in &out {
            inner.claimed.insert(step.id.clone());
        }
        out
    }

    /// Claim every pending step, for the start of the process.
    pub fn claim_all(&self) -> Vec<Step> {
        let mut inner = lock(&self.inner);
        self.load_locked(&mut inner);
        let out: Vec<Step> = inner
            .steps
            .iter()
            .rev()
            .filter(|step| !inner.claimed.contains(&step.id))
            .cloned()
            .collect();
        for step in &out {
            inner.claimed.insert(step.id.clone());
        }
        out
    }

    /// Mark a claimed step finished and drop it from the file.
    pub fn complete(&self, id: &str) {
        let mut inner = lock(&self.inner);
        self.load_locked(&mut inner);
        inner.claimed.remove(id);
        let before = inner.steps.len();
        inner.steps.retain(|step| step.id != id);
        if inner.steps.len() != before {
            if let Err(error) = self.save_locked(&inner) {
                eprintln!("hook: {error}");
            }
        }
    }
}

fn pending_locked(inner: &Inner, chat_id: &str) -> Vec<Step> {
    inner
        .steps
        .iter()
        .rev()
        .filter(|step| step.chat_id == chat_id && !inner.claimed.contains(&step.id))
        .cloned()
        .collect()
}

/// What `cleanup.add` asked for, after validation.
struct AddArgs {
    name: String,
    code: String,
    timeout_secs: u64,
}

fn parse_add(args: &Value) -> Result<AddArgs, HostError> {
    let name = args
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .ok_or_else(|| {
            HostError::invalid(
                "`name` is required: one short label for the step, e.g. \"restore window topmost\".",
            )
        })?;
    if name.chars().count() > 120 {
        return Err(HostError::invalid(
            "`name` is too long for a label; keep it under 120 characters.",
        ));
    }
    let code = args
        .get("code")
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|code| !code.trim().is_empty())
        .ok_or_else(|| {
            HostError::invalid(
                "`cleanup.add` needs `code` (a script in the same dialect as execute_code) or `fn` (a function).",
            )
        })?;
    if code.len() > MAX_CODE_BYTES {
        return Err(HostError::invalid(format!(
            "The cleanup script is too long ({} bytes; at most {MAX_CODE_BYTES}).",
            code.len()
        )));
    }
    let timeout_secs = args
        .get("timeout")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value >= 1.0)
        .map(|value| value.min(MAX_TIMEOUT_SECS as f64) as u64)
        .unwrap_or(DEFAULT_TIMEOUT_SECS);
    Ok(AddArgs {
        name: name.to_string(),
        code,
        timeout_secs,
    })
}

fn parse_name(args: &Value) -> Result<String, HostError> {
    args.get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .ok_or_else(|| {
            HostError::invalid("`name` is required: the name the step was registered with.")
        })
}

fn new_id() -> String {
    format!("cleanup_{}", uuid::Uuid::new_v4().simple())
}

fn views(steps: &[Step]) -> Vec<Value> {
    steps
        .iter()
        .map(|step| {
            json!({
                "name": step.name,
                "machine": step.machine,
                "timeout": step.timeout_secs,
            })
        })
        .collect()
}

/// The `cleanup.*` calls of one script using this machine's host.
///
/// A script on the machine running the turn answers from this process's board.
/// A script on another machine forwards the call over the relay to the machine
/// running the turn, so the board has one owner and the steps run where the
/// turn ends. Cleanup code itself gets a refusal: a step may not register more.
pub(crate) fn host_call(
    state: &Arc<AppState>,
    chat_id: &str,
    route: &Route,
    machine: &str,
    user_initiated: bool,
    path: &str,
    args: &Value,
) -> Result<Value, HostError> {
    match route {
        Route::Running => {
            return Err(HostError::denied(
                "Cleanup code runs after the turn has ended and cannot register, list or cancel cleanup steps.",
            ));
        }
        Route::None => {
            return Err(HostError::unavailable(
                "Cleanup is only available inside a conversation's turn.",
            ));
        }
        Route::Remote { device, instance } => {
            let (method, params) = match path {
                "cleanup.add" => {
                    let add = parse_add(args).map_err(|error| error.at(path))?;
                    (
                        "cleanup.register",
                        json!({
                            "chatId": chat_id,
                            "name": add.name,
                            "code": add.code,
                            "timeoutSecs": add.timeout_secs,
                            "machine": machine,
                            "machineId": crate::devices::local_id(state),
                            "userInitiated": user_initiated,
                        }),
                    )
                }
                "cleanup.list" => ("cleanup.list", json!({ "chatId": chat_id })),
                "cleanup.remove" => {
                    let name = parse_name(args).map_err(|error| error.at(path))?;
                    (
                        "cleanup.remove",
                        json!({ "chatId": chat_id, "name": name }),
                    )
                }
                other => {
                    return Err(HostError::unavailable(format!(
                        "`{other}` is not a cleanup function."
                    )))
                }
            };
            let answer = crate::rt::handle().block_on(state.relay.rpc_to(
                device,
                instance,
                method,
                params,
                Duration::from_secs(20),
            ));
            return answer.map_err(|failure| match failure.code.as_str() {
                "timeout" | "offline" | "device_offline" => HostError::unavailable(format!(
                    "The machine running this turn could not be reached to record the cleanup step: {}",
                    failure.message
                ))
                .at(path),
                _ => HostError::failed(failure.message).at(path),
            });
        }
        Route::Local => {}
    }

    match path {
        "cleanup.add" => {
            let add = parse_add(args).map_err(|error| error.at(path))?;
            let step = Step {
                id: new_id(),
                chat_id: chat_id.to_string(),
                name: add.name,
                code: add.code,
                machine: machine.to_string(),
                machine_id: None,
                timeout_secs: add.timeout_secs,
                user_initiated,
                registered_at: crate::store::now_ms(),
            };
            let name = step.name.clone();
            let pending = state
                .cleanup
                .register(step)
                .map_err(|error| HostError::failed(error).at(path))?;
            Ok(json!({
                "registered": true,
                "name": name,
                "pending": views(&pending),
            }))
        }
        "cleanup.list" => {
            let pending = state.cleanup.pending(chat_id);
            Ok(json!({
                "steps": views(&pending),
                "note": if pending.is_empty() {
                    "No cleanup steps are pending for this conversation."
                } else {
                    "These run automatically when the turn ends, last-registered first. cleanup.remove({ name }) cancels one."
                },
            }))
        }
        "cleanup.remove" => {
            let name = parse_name(args).map_err(|error| error.at(path))?;
            let (_, pending) = state
                .cleanup
                .remove(chat_id, &name)
                .map_err(|error| HostError::invalid(error).at(path))?;
            Ok(json!({
                "removed": true,
                "name": name,
                "pending": views(&pending),
            }))
        }
        other => Err(HostError::unavailable(format!(
            "`{other}` is not a cleanup function."
        ))
        .at(path)),
    }
}

/// One machine registering a step over the relay: a script running there called
/// `cleanup.add` while this machine runs the turn.
pub(crate) fn remote_register(
    state: &Arc<AppState>,
    chat_id: &str,
    args: &Value,
) -> Result<Value, String> {
    let chat_id = chat_id.trim();
    if chat_id.is_empty() {
        return Err("Name the conversation the step belongs to.".to_string());
    }
    let add = parse_add(args).map_err(|error| error.message)?;
    let machine = args
        .get("machine")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|machine| !machine.is_empty())
        .unwrap_or("Another machine")
        .to_string();
    let machine_id = args
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "The machine that registered the step sent no device id.".to_string())?
        .to_string();
    let user_initiated = args
        .get("userInitiated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let step = Step {
        id: new_id(),
        chat_id: chat_id.to_string(),
        name: add.name.clone(),
        code: add.code,
        machine,
        machine_id: Some(machine_id),
        timeout_secs: add.timeout_secs,
        user_initiated,
        registered_at: crate::store::now_ms(),
    };
    let pending = state.cleanup.register(step)?;
    Ok(json!({
        "registered": true,
        "name": add.name,
        "pending": views(&pending),
    }))
}

/// The pending steps of a conversation, for a script on another machine asking.
pub(crate) fn remote_list(state: &AppState, chat_id: &str) -> Value {
    let pending = state.cleanup.pending(chat_id);
    json!({
        "steps": views(&pending),
        "note": if pending.is_empty() {
            "No cleanup steps are pending for this conversation."
        } else {
            "These run automatically when the turn ends, last-registered first. cleanup.remove({ name }) cancels one."
        },
    })
}

/// Cancel one pending step from a script on another machine.
pub(crate) fn remote_remove(state: &AppState, chat_id: &str, name: &str) -> Result<Value, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("`name` is required: the name the step was registered with.".to_string());
    }
    let (_, pending) = state.cleanup.remove(chat_id, name)?;
    Ok(json!({
        "removed": true,
        "name": name,
        "pending": views(&pending),
    }))
}

/// Run the conversation's pending cleanup steps now that its turn is over.
///
/// Called from `turn::finish`, which every way out of a turn goes through. It
/// only takes the steps and spawns the work: the reply is already out, and the
/// turn's own bookkeeping must not wait for a script that may take seconds. A
/// cleanup step gets its own cancellation — a stopped turn still puts back what
/// it changed.
pub fn finish_turn(state: &Arc<AppState>, chat_id: &str) {
    let steps = state.cleanup.claim(chat_id);
    if steps.is_empty() {
        return;
    }
    let state = state.clone();
    let chat_id = chat_id.to_string();
    crate::rt::spawn(async move {
        let mut results: Vec<(Step, StepResult)> = Vec::with_capacity(steps.len());
        for step in steps {
            let result = run_step(&state, &step).await;
            state.cleanup.complete(&step.id);
            crate::turn::trace(&format!(
                "cleanup step \"{}\" on {}: {}{}",
                result.name,
                result.machine,
                result.status,
                result
                    .error
                    .as_deref()
                    .map(|error| format!(" ({error})"))
                    .unwrap_or_default()
            ));
            results.push((step, result));
        }
        let text = format_note(&results, false);
        report_chat(&state, &chat_id, &text);
    });
}

/// Run whatever cleanup a previous process left on disk before it could run.
/// Called once at startup. A step that cannot run (its machine is offline, the
/// relay is not connected) is reported as not run in its conversation — the
/// person is never left with a change that was quietly never put back.
pub fn recover(state: &Arc<AppState>) {
    let steps = state.cleanup.claim_all();
    if steps.is_empty() {
        return;
    }
    let state = state.clone();
    crate::rt::spawn(async move {
        let mut results: Vec<(Step, StepResult)> = Vec::with_capacity(steps.len());
        for step in steps {
            let result = run_step(&state, &step).await;
            state.cleanup.complete(&step.id);
            crate::turn::trace(&format!(
                "cleanup step \"{}\" from an earlier turn on {}: {}",
                result.name, result.machine, result.status
            ));
            results.push((step, result));
        }
        // One note per conversation, in the order each conversation's steps
        // appeared (they are already in run order).
        let mut order: Vec<String> = Vec::new();
        for (step, _) in &results {
            if !order.contains(&step.chat_id) {
                order.push(step.chat_id.clone());
            }
        }
        for chat_id in order {
            let mine: Vec<(Step, StepResult)> = results
                .iter()
                .filter(|(step, _)| step.chat_id == chat_id)
                .cloned()
                .collect();
            let text = format_note(&mine, true);
            report_chat(&state, &chat_id, &text);
        }
    });
}

/// The hidden system note the transcript gets: what ran and what each step
/// returned.
fn format_note(results: &[(Step, StepResult)], recovered: bool) -> String {
    let mut text = String::from(if recovered {
        "[Cleanup from an earlier turn ran when Hook started]\n"
    } else {
        "[Cleanup after the turn]\n"
    });
    for (step, result) in results {
        text.push_str(&format!(
            "- {} ({}): {}",
            step.name,
            result.machine,
            describe_status(&result.status)
        ));
        if let Some(output) = &result.output {
            text.push_str(&format!(" — {output}"));
        }
        if let Some(error) = &result.error {
            text.push_str(&format!(" — {error}"));
        }
        text.push('\n');
    }
    let unfinished = results.iter().any(|(_, result)| result.status != "done");
    if unfinished {
        text.push_str(
            "Some cleanup did not finish; the change it was undoing may still be in place.\n",
        );
    }
    text.push_str("These steps run automatically and need no action; they are part of the conversation's record.");
    text
}

fn describe_status(status: &str) -> &'static str {
    match status {
        "done" => "done",
        "timeout" => "timed out",
        "not_run" => "not run",
        _ => "failed",
    }
}

/// One step's run, on this process's machine or over the relay on the machine
/// it was registered from.
async fn run_step(state: &Arc<AppState>, step: &Step) -> StepResult {
    let started = Instant::now();
    let outcome = match step.machine_id.as_deref() {
        Some(device) => run_remote(state, device, step).await,
        None => run_local(state, step).await,
    };
    let (status, error, output) = outcome;
    StepResult {
        name: step.name.clone(),
        machine: step.machine.clone(),
        status: status.to_string(),
        error,
        output,
        duration_ms: started.elapsed().as_millis() as u64,
    }
}

/// How a step's execution came out: done, failed with the error, timed out, or
/// not run because the machine could not take it.
fn classify(execution: Execution) -> (String, Option<String>, Option<String>) {
    let output = summarize(&execution);
    match &execution.error {
        None => ("done".to_string(), None, output),
        Some(error) if error.kind == ScriptErrorKind::Timeout => {
            ("timeout".to_string(), Some(error.to_string()), output)
        }
        Some(error) if error.kind == ScriptErrorKind::Unavailable => {
            ("not_run".to_string(), Some(error.to_string()), output)
        }
        Some(error) => ("failed".to_string(), Some(error.to_string()), output),
    }
}

/// The part of an execution's output worth keeping in the note.
fn summarize(execution: &Execution) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    if !execution.stdout.trim().is_empty() {
        parts.push(execution.stdout.trim_end().to_string());
    }
    if let Some(value) = &execution.value {
        let text = match value {
            Value::String(text) => text.clone(),
            Value::Null => String::new(),
            other => other.to_string(),
        };
        if !text.trim().is_empty() {
            parts.push(text);
        }
    }
    if !execution.stderr.trim().is_empty() {
        parts.push(format!("[stderr] {}", execution.stderr.trim_end()));
    }
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join("\n");
    if joined.chars().count() <= MAX_OUTPUT_CHARS {
        Some(joined)
    } else {
        let clipped: String = joined.chars().take(MAX_OUTPUT_CHARS).collect();
        Some(format!("{clipped}…"))
    }
}

fn step_limits(state: &AppState, step: &Step) -> hook_code::Limits {
    let engine = &state.cfg.engine;
    hook_code::Limits {
        timeout: Duration::from_secs(step.timeout_secs.clamp(1, MAX_TIMEOUT_SECS)),
        max_output_bytes: engine.max_output_bytes,
        max_output_lines: engine.max_output_lines,
        memory_bytes: engine.memory_bytes,
        stack_bytes: engine.stack_bytes,
        max_host_calls: engine.max_host_calls,
    }
}

async fn run_local(
    state: &Arc<AppState>,
    step: &Step,
) -> (String, Option<String>, Option<String>) {
    let runtime = crate::engine_turn::local_runtime(state);
    let cancel = hook_code::Cancellation::new();
    let host = crate::engine_turn::cleanup_host(state.clone(), step);
    let exec_host = host.for_execution(&cancel).unwrap_or(host);
    let request = hook_code::RunRequest {
        code: step.code.clone(),
        functions: crate::api::paths(),
        limits: step_limits(state, step),
        cancel,
    };
    let execution = runtime.run(request, exec_host).await;
    classify(execution)
}

async fn run_remote(
    state: &Arc<AppState>,
    device: &str,
    step: &Step,
) -> (String, Option<String>, Option<String>) {
    let request = hook_code::RunRequest {
        code: step.code.clone(),
        functions: crate::api::paths(),
        limits: step_limits(state, step),
        cancel: hook_code::Cancellation::new(),
    };
    // A cleanup step is not part of the turn's origin: the script it runs may
    // not register more cleanup.
    let route = hook_engine::machines::CodeRunRoute {
        origin: None,
        cleanup: true,
    };
    let (params, wait) = hook_engine::machines::code_run_params(
        &step.chat_id,
        step.user_initiated,
        &request,
        &route,
    );
    let answer = state.relay.rpc(device, "code.run", params, wait).await;
    let execution = hook_engine::machines::execution_from_reply(answer.map_err(|failure| {
        hook_engine::machines::RelayFailure {
            code: failure.code,
            message: failure.message,
        }
    }));
    classify(execution)
}

/// Append the note to its conversation as a hidden system message — the same
/// shape a finished background job's note takes — and tell the window.
fn report_chat(state: &Arc<AppState>, chat_id: &str, text: &str) {
    let result = state.store.update(chat_id, |chat| {
        let mut message = Message::new("system", text, "complete");
        message.hidden = true;
        crate::turn::push_mid_turn(chat, message, false);
        chat.meta.updated_at = crate::store::now_ms();
    });
    match result {
        Ok(chat) => {
            crate::turn::emit(
                state,
                chat_id,
                crate::turn::StreamEvent::Done {
                    messages: chat.messages.clone(),
                    meta: chat.meta.clone(),
                },
            );
            state.sync.wake();
        }
        Err(error) => {
            crate::turn::trace(&format!(
                "cleanup note for {chat_id} could not be written: {error}"
            ));
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Chat;
    use hook_code::CodeRuntime;

    fn new_chat(state: &Arc<AppState>) -> String {
        let mut chat = Chat::new();
        let id = chat.meta.id.clone();
        state.store.create(&mut chat).expect("a chat");
        id
    }

    fn run_script(state: &Arc<AppState>, chat_id: &str, code: &str) -> Execution {
        let request = hook_code::RunRequest {
            code: code.to_string(),
            functions: crate::api::paths(),
            limits: hook_code::Limits::default(),
            cancel: hook_code::Cancellation::new(),
        };
        let host = crate::engine_turn::test_turn_host(state.clone(), chat_id);
        crate::rt::handle().block_on(hook_code::QuickJsRuntime.run(request, host))
    }

    fn wait_for_note(state: &Arc<AppState>, chat_id: &str) -> String {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(chat) = state.store.load(chat_id) {
                if let Some(note) = chat
                    .messages
                    .iter()
                    .rev()
                    .find(|message| {
                        message.role == "system"
                            && message.hidden
                            && message.content.starts_with("[Cleanup")
                    })
                {
                    return note.content.clone();
                }
            }
            if Instant::now() >= deadline {
                panic!("no cleanup note arrived in the conversation");
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn wait_until_empty(state: &Arc<AppState>, chat_id: &str) {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if state.cleanup.pending(chat_id).is_empty() {
                return;
            }
            if Instant::now() >= deadline {
                panic!("cleanup steps never finished");
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hook-cleanup-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("a temp dir");
        dir
    }

    fn script_with_file(template: &str, file: &Path) -> String {
        let quoted = serde_json::to_string(&file.to_string_lossy().to_string()).unwrap();
        template.replace("__FILE__", &quoted)
    }

    #[test]
    fn the_board_replaces_a_same_named_step_and_lists_last_registered_first() {
        let dir = temp_dir("board");
        let board = CleanupBoard::new(&dir);
        let step = |chat: &str, name: &str| Step {
            id: new_id(),
            chat_id: chat.to_string(),
            name: name.to_string(),
            code: "return 1".into(),
            machine: "BMO".into(),
            machine_id: None,
            timeout_secs: DEFAULT_TIMEOUT_SECS,
            user_initiated: true,
            registered_at: crate::store::now_ms(),
        };
        board.register(step("chat", "a")).unwrap();
        board.register(step("chat", "b")).unwrap();
        let names = |steps: Vec<Step>| -> Vec<String> {
            steps.into_iter().map(|step| step.name).collect()
        };
        assert_eq!(names(board.pending("chat")), vec!["b", "a"]);
        // Registering the same name again replaces the old step and puts the
        // new one where it was registered: last, so it runs first.
        board.register(step("chat", "a")).unwrap();
        assert_eq!(names(board.pending("chat")), vec!["a", "b"]);
        board.register(step("other", "c")).unwrap();
        assert_eq!(board.pending("chat").len(), 2);
        assert_eq!(board.claim("other").len(), 1);
        assert!(board.pending("chat").len() == 2, "another conversation's claim touches nothing");
    }

    #[test]
    fn a_script_registers_cleanup_with_code_and_fn_and_the_turn_end_runs_it_last_first() {
        let state = crate::state::test_state("cleanup-turn");
        let chat = new_chat(&state);
        let dir = temp_dir("turn");
        let file = dir.join("result.txt");
        let file_text = serde_json::to_string(&file.to_string_lossy().to_string()).unwrap();
        let first_code = serde_json::to_string(&format!(
            "await fs.write({{ path: {file_text}, content: 'one' }}); return 'first done';"
        ))
        .unwrap();
        let script = format!(
            r#"
            const first = await cleanup.add({{ name: "first", code: {first_code} }});
            const second = await cleanup.add({{ name: "second", fn: async () => {{ await fs.write({{ path: {file_text}, content: 'two' }}); return 'second done'; }} }});
            const listed = await cleanup.list();
            return {{ first: first.registered, second: second.name, listed: listed.steps.map((step) => step.name) }};
            "#
        );
        let registered = run_script(&state, &chat, &script);
        assert!(registered.error.is_none(), "{:?}", registered.error);
        assert_eq!(
            registered.value,
            Some(json!({ "first": true, "second": "second", "listed": ["second", "first"] }))
        );
        assert_eq!(state.cleanup.pending(&chat).len(), 2);

        // The turn ends: turn::finish is the one door every way out of a turn
        // goes through, and it runs the steps.
        crate::turn::finish(&state, &chat);
        let note = wait_for_note(&state, &chat);
        wait_until_empty(&state, &chat);
        let second_at = note.find("- second").expect("second ran");
        let first_at = note.find("- first").expect("first ran");
        assert!(second_at < first_at, "last registered runs first: {note}");
        assert!(note.contains("second done"), "{note}");
        assert!(note.contains("first done"), "{note}");
        // Both steps really ran with the machine's host functions; the last one
        // to run (the first registered) left its file behind.
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "one");

        // A second turn end does not re-run a step.
        crate::turn::finish(&state, &chat);
        std::thread::sleep(Duration::from_millis(150));
        assert!(state.cleanup.pending(&chat).is_empty());
        let notes = state
            .store
            .load(&chat)
            .unwrap()
            .messages
            .iter()
            .filter(|message| message.content.starts_with("[Cleanup"))
            .count();
        assert_eq!(notes, 1, "the note is written once");
    }

    #[test]
    fn cleanup_can_be_listed_and_removed_before_the_turn_ends() {
        let state = crate::state::test_state("cleanup-remove");
        let chat = new_chat(&state);
        let dir = temp_dir("remove");
        let script = script_with_file(
            r#"
            void __FILE__;
            await cleanup.add({ name: "keep", code: "return 'kept';" });
            await cleanup.add({ name: "cancel", code: "throw new Error('must not run');" });
            const listed = await cleanup.list();
            const removed = await cleanup.remove({ name: "cancel" });
            let missing = "";
            try { await cleanup.remove({ name: "cancel" }); } catch (error) { missing = error.message; }
            return { before: listed.steps.map((s) => s.name), after: removed.pending.map((s) => s.name), missing };
            "#,
            &dir.join("unused.txt"),
        );
        let ran = run_script(&state, &chat, &script);
        assert!(ran.error.is_none(), "{:?}", ran.error);
        let value = ran.value.expect("a value");
        assert_eq!(value["before"], json!(["cancel", "keep"]));
        assert_eq!(value["after"], json!(["keep"]));
        assert!(!value["missing"].as_str().unwrap().is_empty(), "{value}");
        assert!(value["missing"].as_str().unwrap().contains("keep"), "{value}");

        crate::turn::finish(&state, &chat);
        let note = wait_for_note(&state, &chat);
        wait_until_empty(&state, &chat);
        assert!(note.contains("- keep"), "{note}");
        assert!(note.contains("kept"), "{note}");
        assert!(!note.contains("cancel"), "the cancelled step did not run: {note}");
    }

    #[test]
    fn a_failing_step_and_a_hanging_step_do_not_stop_the_rest() {
        let state = crate::state::test_state("cleanup-failures");
        let chat = new_chat(&state);
        let script = r#"
            await cleanup.add({ name: "hang", code: "await sleep(20000); return 'late';", timeout: 1 });
            await cleanup.add({ name: "boom", code: "throw new Error('boom');" });
            await cleanup.add({ name: "good", code: "return 'fine';" });
        "#;
        let ran = run_script(&state, &chat, script);
        assert!(ran.error.is_none(), "{:?}", ran.error);
        let started = Instant::now();
        crate::turn::finish(&state, &chat);
        let note = wait_for_note(&state, &chat);
        wait_until_empty(&state, &chat);
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "a hanging step is cut off by its own timeout: {:?}",
            started.elapsed()
        );
        assert!(note.contains("- good (") && note.contains("done"), "{note}");
        assert!(note.contains("fine"), "{note}");
        assert!(note.contains("- boom") && note.contains("failed"), "{note}");
        assert!(note.contains("boom"), "{note}");
        assert!(note.contains("- hang") && note.contains("timed out"), "{note}");
        assert!(
            note.contains("Some cleanup did not finish"),
            "the person is told something did not finish: {note}"
        );
        // Run order is still last-registered first even with failures between.
        let good_at = note.find("- good").unwrap();
        let boom_at = note.find("- boom").unwrap();
        let hang_at = note.find("- hang").unwrap();
        assert!(good_at < boom_at && boom_at < hang_at, "{note}");
    }

    #[test]
    fn a_cleanup_step_cannot_register_more_cleanup() {
        let state = crate::state::test_state("cleanup-nested");
        let chat = new_chat(&state);
        let script = r#"
            await cleanup.add({
                name: "nested",
                code: "try { await cleanup.add({ name: 'inner', code: 'return 1' }); return 'registered'; } catch (error) { return error.name + ': ' + error.message; }"
            });
        "#;
        let ran = run_script(&state, &chat, script);
        assert!(ran.error.is_none(), "{:?}", ran.error);
        crate::turn::finish(&state, &chat);
        let note = wait_for_note(&state, &chat);
        wait_until_empty(&state, &chat);
        assert!(note.contains("denied"), "{note}");
        assert!(!note.contains("- inner"), "{note}");
    }

    #[test]
    fn a_step_registered_on_another_machine_runs_there_over_the_relay() {
        // Registration over the relay records the step on the machine running
        // the turn, with the registering machine's device id. In a test process
        // there is no relay connection, so the step is reported as not run
        // rather than silently dropped.
        let state = crate::state::test_state("cleanup-remote");
        let chat = new_chat(&state);
        let answer = remote_register(
            &state,
            &chat,
            &json!({
                "name": "restore window",
                "code": "return 'restored';",
                "timeout": 5,
                "machine": "Mac",
                "machineId": "dev_mac",
                "userInitiated": true,
            }),
        )
        .expect("registered");
        assert_eq!(answer["registered"], true);
        assert_eq!(answer["pending"][0]["machine"], "Mac");
        let listed = remote_list(&state, &chat);
        assert_eq!(listed["steps"][0]["name"], "restore window");

        crate::turn::finish(&state, &chat);
        let note = wait_for_note(&state, &chat);
        wait_until_empty(&state, &chat);
        assert!(note.contains("- restore window (Mac): not run"), "{note}");
    }

    #[test]
    fn steps_left_on_disk_run_at_the_next_start_and_report_as_not_run_when_unreachable() {
        let dir = temp_dir("restart");
        let chat = {
            let state = crate::state::test_state_at(&dir);
            let chat = new_chat(&state);
            let script = r#"
                await cleanup.add({ name: "local", code: "return 'put back';" });
            "#;
            let ran = run_script(&state, &chat, script);
            assert!(ran.error.is_none(), "{:?}", ran.error);
            // The process quits before the turn ends: the step is on disk and
            // nothing ran it.
            assert!(state.cleanup.pending(&chat).len() == 1);
            chat
        };

        // The next start recovers it.
        let state = crate::state::test_state_at(&dir);
        assert_eq!(state.cleanup.pending(&chat).len(), 1);
        recover(&state);
        let note = wait_for_note(&state, &chat);
        wait_until_empty(&state, &chat);
        assert!(
            note.starts_with("[Cleanup from an earlier turn ran when Hook started]"),
            "{note}"
        );
        assert!(note.contains("- local (") && note.contains("done"), "{note}");
        assert!(note.contains("put back"), "{note}");

        // A step for another machine that cannot be reached is reported as not
        // run, never silently left pending.
        let state2 = crate::state::test_state("cleanup-restart-unreachable");
        let chat2 = new_chat(&state2);
        state2
            .cleanup
            .register(Step {
                id: new_id(),
                chat_id: chat2.clone(),
                name: "offline machine".into(),
                code: "return 1;".into(),
                machine: "Mac".into(),
                machine_id: Some("dev_mac".into()),
                timeout_secs: 5,
                user_initiated: true,
                registered_at: crate::store::now_ms(),
            })
            .unwrap();
        recover(&state2);
        let note = wait_for_note(&state2, &chat2);
        wait_until_empty(&state2, &chat2);
        assert!(note.contains("- offline machine (Mac): not run"), "{note}");
    }

    #[test]
    fn cleanup_is_refused_without_a_turn_or_inside_cleanup_code() {
        let state = crate::state::test_state("cleanup-route");
        let chat = new_chat(&state);
        let args = json!({ "name": "x", "code": "return 1" });
        let none = host_call(
            &state,
            &chat,
            &Route::None,
            "BMO",
            true,
            "cleanup.add",
            &args,
        )
        .unwrap_err();
        assert_eq!(none.kind, hook_code::HostErrorKind::Unavailable);
        let running = host_call(
            &state,
            &chat,
            &Route::Running,
            "BMO",
            true,
            "cleanup.add",
            &args,
        )
        .unwrap_err();
        assert_eq!(running.kind, hook_code::HostErrorKind::Denied);
        assert!(state.cleanup.pending(&chat).is_empty());
    }

    /// The acceptance case from the feature request, on a real window: a script
    /// marks a window always-on-top to look at it, registers the undo with
    /// `cleanup.add`, and the turn is stopped before any final answer. The window
    /// is back to normal with no further agent action.
    #[cfg(windows)]
    #[test]
    #[ignore = "opens a real off-screen window on this desktop; run with --ignored on Windows"]
    fn the_always_on_top_example_is_restored_even_when_the_turn_is_stopped() {
        use std::process::{Command, Stdio};

        let state = crate::state::test_state("cleanup-topmost");
        let chat = new_chat(&state);
        let dir = temp_dir("topmost");
        let handle_file = dir.join("hwnd.txt");
        let window_script = dir.join("window.ps1");
        let window_ps = format!(
            r#"
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object System.Windows.Forms.Form
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(-32000, -32000)
$form.Size = New-Object System.Drawing.Size(140, 70)
$form.ShowInTaskbar = $false
$form.Text = 'Hook cleanup test'
$form.Show()
Set-Content -Path '{}' -Value $form.Handle.ToInt64()
[System.Windows.Forms.Application]::Run($form)
"#,
            handle_file.display()
        );
        std::fs::write(&window_script, window_ps).unwrap();
        let mut window = Command::new("powershell")
            .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
            .arg(&window_script)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("a PowerShell window");

        let hwnd = {
            let deadline = Instant::now() + Duration::from_secs(20);
            loop {
                if let Ok(text) = std::fs::read_to_string(&handle_file) {
                    if let Ok(hwnd) = text.trim().parse::<i64>() {
                        if hwnd != 0 {
                            break hwnd;
                        }
                    }
                }
                if Instant::now() >= deadline {
                    let _ = window.kill();
                    panic!("the test window did not report its handle");
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        };

        // One PowerShell command adds the two Win32 helpers and answers whether
        // WS_EX_TOPMOST is set on the window afterwards.
        let command = |action: &str| -> String {
            format!(
                "Add-Type -Namespace HookTest -Name Win -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags); [DllImport(\"user32.dll\", EntryPoint=\"GetWindowLongPtr\")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int index); public static bool Top(IntPtr h) {{ return SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 19); }} public static bool UnTop(IntPtr h) {{ return SetWindowPos(h, new IntPtr(-2), 0, 0, 0, 0, 19); }} public static bool IsTop(IntPtr h) {{ return (GetWindowLongPtr(h, -20).ToInt64() & 8) != 0; }}'; $h = [IntPtr]::new({hwnd}); [HookTest.Win]::{action}($h) | Out-Null; Write-Output ([HookTest.Win]::IsTop($h))"
            )
        };
        let make_topmost = command("Top");
        let clear_topmost = command("UnTop");
        let check = command("IsTop");

        let make_json = serde_json::to_string(&make_topmost).unwrap();
        let cleanup_code = format!(
            "await shell.run({{ shell: \"powershell\", command: {} }}); return \"topmost cleared\";",
            serde_json::to_string(&clear_topmost).unwrap()
        );
        let cleanup_code_json = serde_json::to_string(&cleanup_code).unwrap();
        let script = format!(
            r#"
            const set = await shell.run({{ shell: "powershell", command: {make_json} }});
            if (!set.ok) throw new Error("could not make the window topmost: " + JSON.stringify(set));
            await cleanup.add({{ name: "restore window topmost", code: {cleanup_code_json} }});
            return set.stdout;
            "#
        );
        let ran = run_script(&state, &chat, &script);
        assert!(ran.error.is_none(), "{:?}", ran.error);
        assert!(
            ran.value
                .as_ref()
                .and_then(Value::as_str)
                .unwrap_or("")
                .contains("True"),
            "the window was made topmost: {:?}",
            ran.value
        );
        // Confirm from outside the sandbox that WS_EX_TOPMOST is really set.
        let style = || -> bool {
            let output = Command::new("powershell")
                .args(["-NoProfile", "-Command", &check])
                .output()
                .expect("a PowerShell check");
            String::from_utf8_lossy(&output.stdout)
                .trim()
                .eq_ignore_ascii_case("true")
        };
        assert!(style(), "the window is always-on-top before the turn ends");

        // The turn is stopped before any final answer: the cancel token is
        // pulled and the turn's door out runs, as Stop does.
        let cancel = crate::provider::CancelToken::new();
        cancel.cancel();
        crate::state::lock(&state.streams).insert(chat.clone(), cancel);
        crate::turn::finish(&state, &chat);
        let note = wait_for_note(&state, &chat);
        wait_until_empty(&state, &chat);
        assert!(
            note.contains("- restore window topmost (") && note.contains("done"),
            "{note}"
        );
        assert!(
            !style(),
            "the window is back to normal after cleanup: {note}"
        );

        let _ = window.kill();
        let _ = window.wait();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
