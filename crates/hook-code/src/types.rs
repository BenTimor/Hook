//! The types the sandbox and its host share.
//!
//! Nothing here names Hook: a host is anything that can answer a named call,
//! and an execution is a record of what a script did.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A turn's stop signal, shared with the interpreter.
///
/// The interrupt handler reads it while JavaScript runs and every host call
/// reads it before and after its work, so a Stop does not wait for a script to
/// notice on its own.
#[derive(Clone, Debug, Default)]
pub struct Cancellation(Arc<AtomicBool>);

impl Cancellation {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cancel(&self) {
        self.0.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// The limits in force for one execution.
///
/// The caller resolves the defaults and the per-call overrides before the
/// runtime sees them, so the runtime never has to guess what "the cap" means.
#[derive(Clone, Debug)]
pub struct Limits {
    pub timeout: Duration,
    pub max_output_bytes: usize,
    pub max_output_lines: usize,
    pub memory_bytes: usize,
    pub stack_bytes: usize,
    pub max_host_calls: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(120),
            max_output_bytes: 64 * 1024,
            max_output_lines: 2_000,
            memory_bytes: 64 * 1024 * 1024,
            stack_bytes: 1024 * 1024,
            max_host_calls: 1_000,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostErrorKind {
    /// The arguments did not match the function's schema.
    Invalid,
    /// Policy refused the call. The message says why, so the model can adapt.
    Denied,
    /// The machine cannot serve this function, or the service is offline.
    Unavailable,
    /// The function ran and failed.
    Failed,
    /// The turn was stopped while the call was in flight.
    Cancelled,
}

impl HostErrorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Invalid => "invalid",
            Self::Denied => "denied",
            Self::Unavailable => "unavailable",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HostError {
    pub kind: HostErrorKind,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    /// The function the error came from, when it is not the one that was called.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub call: Option<String>,
}

impl HostError {
    pub fn new(kind: HostErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            code: None,
            call: None,
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(HostErrorKind::Invalid, message)
    }

    pub fn denied(message: impl Into<String>) -> Self {
        Self::new(HostErrorKind::Denied, message)
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new(HostErrorKind::Unavailable, message)
    }

    pub fn failed(message: impl Into<String>) -> Self {
        Self::new(HostErrorKind::Failed, message)
    }

    pub fn cancelled() -> Self {
        Self::new(HostErrorKind::Cancelled, "the turn was stopped")
    }

    pub fn with_code(mut self, code: impl Into<String>) -> Self {
        self.code = Some(code.into());
        self
    }

    pub fn at(mut self, call: impl Into<String>) -> Self {
        self.call = Some(call.into());
        self
    }
}

impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.kind.as_str(), self.message)
    }
}

impl std::error::Error for HostError {}

/// Where an execution ran. The host is built per execution, on the machine that
/// answers, so it is the authority on this — not the device the person typed on.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HostContext {
    pub machine: String,
    pub platform: String,
    pub directory: Option<String>,
}

impl Default for HostContext {
    fn default() -> Self {
        Self {
            machine: "unknown".into(),
            platform: String::new(),
            directory: None,
        }
    }
}

/// A picture a host call opened. The engine turns each one into a user frame
/// right after the tool result, because a tool result is text-only everywhere.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HostImage {
    pub data_url: String,
    /// The caption the picture travels with, usually empty.
    pub caption: String,
}

/// The threading bound a trait needs on a host that has threads.
///
/// A native product hands a host to another thread, so its implementations have
/// to be `Send + Sync`. A page has one thread and values that belong to it, so
/// demanding that there would make a browser's own host impossible to write --
/// and the answer would be a second, laxer trait, which is exactly the
/// divergence this crate exists to prevent. One name, and the target decides the
/// bound; the rules inside stay identical.
#[cfg(not(target_arch = "wasm32"))]
pub trait MaybeSend: Send + Sync {}
#[cfg(not(target_arch = "wasm32"))]
impl<T: Send + Sync + ?Sized> MaybeSend for T {}

#[cfg(target_arch = "wasm32")]
pub trait MaybeSend {}
#[cfg(target_arch = "wasm32")]
impl<T: ?Sized> MaybeSend for T {}

/// A host call in flight.
#[cfg(not(target_arch = "wasm32"))]
pub type HostFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Value, HostError>> + Send + 'a>>;
#[cfg(target_arch = "wasm32")]
pub type HostFuture<'a> = Pin<Box<dyn Future<Output = Result<Value, HostError>> + 'a>>;

/// One script running in flight, owned by the host that finishes it.
///
/// A script that is moved to the background is handed back to the host as this
/// future: the turn stops polling it, the host keeps driving it to its end and
/// records what it produced.
#[cfg(not(target_arch = "wasm32"))]
pub type ExecutionFuture = Pin<Box<dyn Future<Output = Execution> + Send + 'static>>;
#[cfg(target_arch = "wasm32")]
pub type ExecutionFuture = Pin<Box<dyn Future<Output = Execution> + 'static>>;

/// What a script that runs off the turn is, for the host that keeps it running.
///
/// The title and the machine are what the person sees in the jobs panel; the
/// code and the limits are what the job's output is formatted with, so a
/// finished job reads exactly as the tool result would have.
#[derive(Clone, Debug)]
pub struct BackgroundSpec {
    /// The call the script came from, when it came from one.
    pub tool_call_id: Option<String>,
    pub title: String,
    pub machine: String,
    pub code: String,
    pub limits: Limits,
}

/// Everything a script can reach.
///
/// The implementation lives outside this crate: it holds the credentials, the
/// policy and the machine the script was sent to. A call is synchronous from
/// the script's point of view — the runtime runs on its own thread — so this
/// trait stays free of an async runtime.
pub trait Host: MaybeSend {
    fn call(&self, name: &str, args: &Value) -> Result<Value, HostError>;

    /// The same call, answered as a future.
    ///
    /// A host on a thread of its own blocks inside [`Host::call`]. A page has
    /// one thread, where blocking would deadlock the window, so a host that
    /// needs the network overrides this instead and the worker runtime awaits
    /// it. The default is `call`, so a host that does not care writes nothing.
    fn call_future<'a>(&'a self, name: &'a str, args: &'a Value) -> HostFuture<'a> {
        Box::pin(async move { self.call(name, args) })
    }

    /// Used to tag the tool result in the transcript. The model needs to know
    /// which computer answered, especially after the person switched devices.
    fn context(&self) -> HostContext {
        HostContext::default()
    }

    /// Pictures a call opened, drained by the engine after each execution.
    fn take_images(&self) -> Vec<HostImage> {
        Vec::new()
    }

    /// Whether a call in this execution rewrote the conversation it is part of,
    /// drained by the engine after each execution.
    ///
    /// Compaction is the only thing that does this: the agent folds its own
    /// context with `context.compact`, and the messages the engine was holding
    /// are then inside a summary the agent wrote. Reading the flag clears it.
    /// The engine answers by rebuilding its history and dropping the rounds it
    /// had accumulated, which is what makes a fold take effect during a run
    /// instead of at the next turn.
    fn take_rewrite(&self) -> bool {
        false
    }

    /// The execution's deadline, so a long host call can stop with the script
    /// instead of outliving it. Called once, before the script runs.
    fn set_deadline(&self, _deadline: Instant) {}

    /// Whether this host can run a script for the named machine. A host that
    /// only knows one computer refuses the rest rather than running the code
    /// somewhere the model did not ask for.
    fn accepts(&self, _machine: &str) -> bool {
        true
    }

    /// Whether this host can take a script off the turn and finish it in the
    /// background. A host that cannot keeps a script inline: a new message or
    /// Stop then cancels the script as it always did, instead of moving it
    /// aside for the person to inspect later.
    fn supports_background(&self) -> bool {
        false
    }

    /// The host one execution runs with, given that execution's own stop
    /// signal. `None` means this host itself.
    ///
    /// A script that outlives the turn needs its own stop: the turn's Stop
    /// must no longer end it once it is a background job of its own. A host
    /// that keeps no per-execution state answers `None`.
    fn for_execution(&self, _stop: &Cancellation) -> Option<Arc<dyn Host>> {
        None
    }

    /// Take a script that is still running off the turn.
    ///
    /// The host records it as a job, drives `run` to its end off this call and
    /// returns the job's id. `stop` is the script's own stop signal: the host
    /// cancels it when the job is stopped, and never for a Stop that ends the
    /// turn.
    fn background(
        &self,
        _spec: BackgroundSpec,
        _run: ExecutionFuture,
        _stop: Cancellation,
    ) -> Result<String, HostError> {
        Err(HostError::unavailable(
            "This host cannot run a script in the background.",
        ))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HostCall {
    pub name: String,
    pub args: Value,
    /// The result, clipped for the record. `None` when the call failed.
    pub result: Option<Value>,
    pub error: Option<HostError>,
    pub started_ms: u64,
    pub duration_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScriptErrorKind {
    /// The TypeScript did not parse.
    Syntax,
    /// The script threw.
    Runtime,
    /// A host function threw and the script did not catch it.
    Host,
    /// The deadline passed.
    Timeout,
    /// Stop was pressed.
    Cancelled,
    /// The output, memory or host-call cap was reached.
    Limit,
    /// The machine could not be reached, or has no runtime.
    Unavailable,
    /// The runtime itself failed. This is a bug in Hook, not in the script.
    Internal,
}

impl ScriptErrorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Syntax => "syntax_error",
            Self::Runtime => "runtime_error",
            Self::Host => "host_error",
            Self::Timeout => "timeout",
            Self::Cancelled => "cancelled",
            Self::Limit => "limit",
            Self::Unavailable => "unavailable",
            Self::Internal => "internal_error",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Syntax => "Syntax error",
            Self::Runtime => "Runtime error",
            Self::Host => "Host call failed",
            Self::Timeout => "Timed out",
            Self::Cancelled => "Cancelled",
            Self::Limit => "Limit reached",
            Self::Unavailable => "Machine unavailable",
            Self::Internal => "Sandbox error",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ScriptError {
    pub kind: ScriptErrorKind,
    pub message: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
    pub last_call: Option<String>,
    pub stack: Option<String>,
}

impl ScriptError {
    pub fn new(kind: ScriptErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            line: None,
            column: None,
            last_call: None,
            stack: None,
        }
    }

    pub fn at(mut self, line: Option<u32>, column: Option<u32>) -> Self {
        self.line = line;
        self.column = column;
        self
    }

    pub fn from_call(mut self, call: impl Into<String>) -> Self {
        self.last_call = Some(call.into());
        self
    }

    pub fn with_stack(mut self, stack: Option<String>) -> Self {
        self.stack = stack.filter(|s| !s.trim().is_empty());
        self
    }
}

impl fmt::Display for ScriptError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.kind.label(), self.message)?;
        if let Some(line) = self.line {
            match self.column {
                Some(column) => write!(f, " (line {line}, column {column})")?,
                None => write!(f, " (line {line})")?,
            }
        }
        Ok(())
    }
}

impl std::error::Error for ScriptError {}

/// What one execution did.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Execution {
    /// The script's return value, if it returned one that is not `undefined`.
    pub value: Option<Value>,
    pub stdout: String,
    pub stderr: String,
    pub error: Option<ScriptError>,
    pub calls: Vec<HostCall>,
    pub truncated: bool,
    #[serde(skip)]
    pub duration: Duration,
    /// The machine that answered. A remote execution fills this from the host;
    /// a local one from the host it was given.
    pub context: Option<HostContext>,
    /// Pictures a call opened, replayed as a user frame after the result.
    pub images: Vec<HostImage>,
}

impl Execution {
    pub fn ok(value: Option<Value>, stdout: String, stderr: String) -> Self {
        Self {
            value,
            stdout,
            stderr,
            error: None,
            calls: Vec::new(),
            truncated: false,
            duration: Duration::ZERO,
            context: None,
            images: Vec::new(),
        }
    }

    pub fn failed(kind: ScriptErrorKind, message: impl Into<String>) -> Self {
        Self {
            value: None,
            stdout: String::new(),
            stderr: String::new(),
            error: Some(ScriptError::new(kind, message)),
            calls: Vec::new(),
            truncated: false,
            duration: Duration::ZERO,
            context: None,
            images: Vec::new(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::failed(ScriptErrorKind::Internal, message)
    }

    pub fn is_error(&self) -> bool {
        self.error.is_some()
    }
}

/// One run of one script.
#[derive(Clone, Debug)]
pub struct RunRequest {
    pub code: String,
    /// The API paths to inject as globals, e.g. `fs.read` or
    /// `workspace.tasks.list`. The runtime does not need the schemas: the host
    /// validates the arguments.
    pub functions: Vec<String>,
    pub limits: Limits,
    pub cancel: Cancellation,
}

/// The sandbox.
///
/// The native implementation evaluates on its own thread and blocks that
/// thread while a host call is in flight; the browser implementation drives a
/// Worker and awaits the same calls. The loop does not know the difference.
///
/// The future is `Send` everywhere it can be. A Worker is a page object and a
/// `JsValue` is deliberately not `Send`, so the browser's future cannot be —
/// which is why the bound is declared per target rather than dropped for
/// everyone: a native runtime still has to be usable from a spawned task.
#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
pub trait CodeRuntime: MaybeSend {
    async fn run(&self, request: RunRequest, host: Arc<dyn Host>) -> Execution;
}

/// A short, safe rendering of a JSON value for the execution record.
pub(crate) fn clip(value: &Value, max_bytes: usize) -> Value {
    let text = serde_json::to_string(value).unwrap_or_default();
    if text.len() <= max_bytes {
        return value.clone();
    }
    let clipped: String = text.chars().take(max_bytes).collect();
    Value::String(format!("{clipped}… ({} bytes)", text.len()))
}
