//! The loop.
//!
//! One model round either answers or asks for a script. A script runs on the
//! machine it names; its result is a tool message; the next round reads it.
//! Nothing else happens here.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use hook_code::{
    BackgroundSpec, Cancellation, CodeRuntime, Execution, ExecutionFuture, Host, HostContext,
    HostImage, Limits, RunRequest, ScriptErrorKind,
};
use serde_json::Value;

use crate::events::{EngineEvent, EventSink};
use crate::message::{ImagePart, Message, ToolCall};
use crate::model::{Model, ModelError, Request, StopReason, Usage};
use crate::runtime::RuntimeBook;
use crate::steer::SteerHandle;
use crate::tool::{self, ExecuteCode, ToolError};

#[derive(Clone, Debug)]
pub struct EngineConfig {
    /// A ceiling on the model rounds one turn may take. `None` — the default —
    /// is no ceiling: a turn runs until the model answers or the person stops
    /// it, because how many rounds a task needs is the task's business, not the
    /// build's. A deployment that wants the old guard back sets a number.
    pub max_steps: Option<usize>,
    pub default_output_bytes: usize,
    pub max_output_bytes: usize,
    pub default_output_lines: usize,
    pub max_output_lines: usize,
    pub memory_bytes: usize,
    pub stack_bytes: usize,
    pub max_host_calls: usize,
}

impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            max_steps: None,
            default_output_bytes: 64 * 1024,
            max_output_bytes: 8 * 1024 * 1024,
            default_output_lines: 2_000,
            max_output_lines: 20_000,
            memory_bytes: 64 * 1024 * 1024,
            stack_bytes: 1024 * 1024,
            max_host_calls: 1_000,
        }
    }
}

pub struct Engine {
    pub model: Arc<dyn Model>,
    pub runtime: Arc<dyn RuntimeBook>,
    pub config: EngineConfig,
    /// Instructions plus the complete API. A pure function of the build, so the
    /// same string is sent to every provider from every host.
    pub system: String,
    /// The API paths injected into the sandbox, e.g. `fs.read`.
    pub functions: Vec<String>,
}

impl Engine {
    pub fn new(
        model: Arc<dyn Model>,
        runtime: Arc<dyn RuntimeBook>,
        config: EngineConfig,
        system: String,
        functions: Vec<String>,
    ) -> Self {
        Self {
            model,
            runtime,
            config,
            system,
            functions,
        }
    }

    /// Runs one turn. `messages` is the history as the model should read it,
    /// including the user message that caused the turn. The returned messages
    /// are only the new ones, in order.
    pub async fn run(
        &self,
        mut input: TurnInput,
        host: Arc<dyn Host>,
        events: &dyn EventSink,
    ) -> Result<TurnOutcome, EngineError> {
        let mut history = std::mem::take(&mut input.messages);
        let mut appended = Vec::new();
        let mut usage = Usage::default();
        // Time the provider's streams were live across the turn, and how many
        // tokens the last request carried. Both are zero when the model did not
        // say: a turn that never streamed has no speed to report.
        let mut stream_ms = 0u64;
        let mut context_tokens = 0u64;

        if input.cancel.is_cancelled() {
            return Ok(TurnOutcome {
                messages: appended,
                usage,
                context_tokens,
                stream_ms,
                stop: TurnStop::Cancelled,
            });
        }

        let mut round = 0usize;

        loop {
            // Whatever arrived while the last step ran is the newest word: the
            // person steered the turn, or a background job finished. It joins
            // the history in the order it arrived, before the next request is
            // built.
            if let Some(steer) = &input.steer {
                for message in steer.take() {
                    history.push(message.clone());
                    appended.push(message);
                }
            }

            if input.cancel.is_cancelled() {
                return Ok(TurnOutcome {
                    messages: appended,
                    usage,
                    context_tokens,
                    stream_ms,
                    stop: TurnStop::Cancelled,
                });
            }

            if self.config.max_steps.is_some_and(|max| round >= max) {
                return Ok(TurnOutcome {
                    messages: appended,
                    usage,
                    context_tokens,
                    stream_ms,
                    stop: TurnStop::StepLimit,
                });
            }

            // The host may look at the conversation between rounds: fold it
            // after it crossed the automatic threshold, or attach a trailing
            // reminder for this request only. A rewrite rebuilds the history
            // from the store the same way a self-compaction does, so the next
            // request starts from the summary and drops the accumulated rounds.
            let mut trailing = None;
            if let Some(before_round) = &input.before_round {
                let update = before_round().await;
                if input.cancel.is_cancelled() {
                    return Ok(TurnOutcome {
                        messages: appended,
                        usage,
                        context_tokens,
                        stream_ms,
                        stop: TurnStop::Cancelled,
                    });
                }
                if update.reload {
                    if let Some(reload) = &input.reload {
                        history = reload();
                        appended.clear();
                        history.push(Message::system(AUTO_COMPACTED));
                        events.event(EngineEvent::Round {
                            messages: Vec::new(),
                            fresh: true,
                        });
                    }
                }
                trailing = update.trailing;
            }
            round += 1;

            let mut messages = history.clone();
            if let Some(trailing) = trailing {
                messages.push(trailing);
            }
            let request = Request {
                system: self.system.clone(),
                messages,
                tools: vec![tool::schema()],
            };

            // A round is cut short when a message arrives while the model is
            // answering, or when the turn is stopped. The round has its own
            // token so the adapter can tell the two apart: a Steer-handed cut
            // hands back what the model had said so far (StopReason::Interrupted)
            // instead of failing the turn.
            let completion = match &input.steer {
                Some(steer) => {
                    let round_cancel = Cancellation::new();
                    let mut answering = Box::pin(self.model.complete(
                        &request,
                        events,
                        &round_cancel,
                    ));
                    let ready = steer.ready();
                    futures_util::pin_mut!(ready);
                    match futures_util::future::select(answering.as_mut(), ready).await {
                        futures_util::future::Either::Left((result, _)) => result,
                        futures_util::future::Either::Right(_) => {
                            round_cancel.cancel();
                            answering.await
                        }
                    }
                }
                // No inbox to watch: the turn's stop signal goes straight to
                // the model, exactly as it always did.
                None => self.model.complete(&request, events, &input.cancel).await,
            };

            let completion = match completion {
                Ok(completion) => completion,
                Err(ModelError::Cancelled) => {
                    return Ok(TurnOutcome {
                        messages: appended,
                        usage,
                        context_tokens,
                        stream_ms,
                        stop: TurnStop::Cancelled,
                    })
                }
                Err(error) => {
                    return Err(EngineError::Model {
                        error,
                        messages: appended,
                    })
                }
            };

            if completion.stop == StopReason::Interrupted {
                // Cut short by a new message, or by Stop.
                if input.cancel.is_cancelled() {
                    // A Stop: the host keeps the partial text itself, and
                    // nothing of this round joins the history.
                    return Ok(TurnOutcome {
                        messages: appended,
                        usage,
                        context_tokens,
                        stream_ms,
                        stop: TurnStop::Cancelled,
                    });
                }
                usage.add(completion.usage);
                stream_ms = stream_ms.saturating_add(completion.stream_ms);
                events.event(EngineEvent::Usage(completion.usage));
                let message = completion.message;
                if said_something(&message) {
                    history.push(message.clone());
                    appended.push(message);
                }
                // The host checkpoints the words that did arrive as their own
                // row; the new message joins the history at the top of the loop
                // and the next round reads it.
                events.event(EngineEvent::Round {
                    messages: appended.clone(),
                    fresh: false,
                });
                continue;
            }

            usage.add(completion.usage);
            stream_ms = stream_ms.saturating_add(completion.stream_ms);
            context_tokens = completion.usage.input_tokens;
            events.event(EngineEvent::Usage(completion.usage));

            let message = completion.message;
            let calls = message.tool_calls.clone();
            // A message that arrived just as the model chose a script: the
            // script was written before the model heard the person, so it does
            // not run. What the model said stands; the next round reads the new
            // message.
            if !calls.is_empty() && input.steer.as_ref().is_some_and(|steer| steer.has_items()) {
                let mut said = message;
                said.tool_calls.clear();
                if said_something(&said) {
                    history.push(said.clone());
                    appended.push(said);
                }
                events.event(EngineEvent::Round {
                    messages: appended.clone(),
                    fresh: false,
                });
                continue;
            }
            history.push(message.clone());
            appended.push(message);

            if calls.is_empty() {
                // An answer that arrived while a message was already waiting is
                // not the last word of this turn: the new message is answered
                // in the next round instead of being left for a turn nobody
                // starts.
                if input.steer.as_ref().is_some_and(|steer| steer.has_items()) {
                    events.event(EngineEvent::Round {
                        messages: appended.clone(),
                        fresh: false,
                    });
                    continue;
                }
                return Ok(TurnOutcome {
                    messages: appended,
                    usage,
                    context_tokens,
                    stream_ms,
                    stop: TurnStop::End,
                });
            }

            let mut folded = false;
            let mut steered = false;
            for call in calls {
                if steered {
                    // A round cut short by a new message leaves its remaining
                    // calls unrun. Every call still owes a result to the
                    // endpoint, so each of them says why it did not run.
                    let result = Message::tool_result(
                        call.id,
                        "Skipped: a new message arrived from the user before this call ran. Answer that message instead.",
                        true,
                    );
                    history.push(result.clone());
                    appended.push(result);
                    continue;
                }
                if call.name != tool::EXECUTE_CODE {
                    let result = Message::tool_result(
                        call.id,
                        format!(
                            "The call was refused: the only tool is `{}`, not `{}`.",
                            tool::EXECUTE_CODE,
                            call.name
                        ),
                        true,
                    );
                    history.push(result.clone());
                    appended.push(result);
                    continue;
                }

                let ran = self.execute(&call, &host, &input, events).await;

                // A call that rewrote the conversation ends the round: the
                // messages before it are inside the summary now, so the history
                // is rebuilt from the store and what this turn had accumulated is
                // dropped with them. The rounds that ran earlier are not lost —
                // the agent wrote the summary that replaces them.
                if host.take_rewrite() {
                    if let Some(reload) = &input.reload {
                        history = reload();
                        appended.clear();
                        // The call's own result would be an orphan without the
                        // assistant message that asked for it, so nothing of this
                        // round is kept. Say why the context just shrank; the next
                        // turn starts from the summary instead.
                        history.push(Message::system(COMPACTED));
                        folded = true;
                        break;
                    }
                }

                match ran {
                    Ran::Done(executed) => {
                        let result =
                            Message::tool_result(call.id, executed.content, executed.is_error);
                        history.push(result.clone());
                        appended.push(result);

                        for image in &executed.images {
                            let message =
                                Message::user(image.caption.clone()).with_images(vec![ImagePart {
                                    data_url: image.data_url.clone(),
                                }]);
                            history.push(message.clone());
                            appended.push(message);
                        }

                        if executed.cancelled || input.cancel.is_cancelled() {
                            return Ok(TurnOutcome {
                                messages: appended,
                                usage,
                                context_tokens,
                                stream_ms,
                                stop: TurnStop::Cancelled,
                            });
                        }
                    }
                    Ran::Steered(executed) => {
                        let result =
                            Message::tool_result(call.id, executed.content, executed.is_error);
                        history.push(result.clone());
                        appended.push(result);
                        steered = true;
                    }
                    Ran::Stopped(executed) => {
                        let result =
                            Message::tool_result(call.id, executed.content, executed.is_error);
                        history.push(result.clone());
                        appended.push(result);
                        return Ok(TurnOutcome {
                            messages: appended,
                            usage,
                            context_tokens,
                            stream_ms,
                            stop: TurnStop::Cancelled,
                        });
                    }
                }
            }

            if folded {
                // The call rewrote the conversation: the list starts over, and a
                // host must drop the ids it handed out for the rounds that are
                // inside the summary now.
                events.event(EngineEvent::Round {
                    messages: Vec::new(),
                    fresh: true,
                });
            } else {
                // The round is complete: every script it asked for has run and
                // its result is in the transcript. A host may checkpoint this
                // list, so a turn cut off here resumes from the next round
                // instead of starting over.
                events.event(EngineEvent::Round {
                    messages: appended.clone(),
                    fresh: false,
                });
            }
        }
    }

    async fn execute(
        &self,
        tool_call: &ToolCall,
        host: &Arc<dyn Host>,
        input: &TurnInput,
        events: &dyn EventSink,
    ) -> Ran {
        let call = match ExecuteCode::parse(&tool_call.arguments) {
            Ok(call) => call,
            Err(error) => return Ran::Done(refused(error)),
        };

        events.event(EngineEvent::ToolStarted {
            id: tool_call.id.clone(),
            name: tool_call.name.clone(),
            arguments: tool_call.arguments.clone(),
            machine: call.machine.clone(),
            title: call.title.clone(),
        });

        let limits = self.resolve_limits(&call);
        let runtime = self.runtime.runtime_for(&call.machine);
        let spec = BackgroundSpec {
            tool_call_id: Some(tool_call.id.clone()),
            title: call.title.clone(),
            machine: call.machine.clone(),
            code: call.code.clone(),
            limits: limits.clone(),
        };

        // A script asked for in the background is never awaited here: the host
        // keeps it running off the turn and the call returns a job id at once.
        if call.background {
            if !host.supports_background() {
                let content = "The call was refused: this host cannot run a script in the background.\nRun it in the foreground instead (without `background`), with the same `timeout`.\nNothing ran."
                    .to_string();
                events.event(EngineEvent::ToolFinished {
                    id: tool_call.id.clone(),
                    output: content.clone(),
                    ok: false,
                    duration_ms: 0,
                    error: Some("background runs are not available here".into()),
                });
                return Ran::Done(Executed {
                    content,
                    is_error: true,
                    cancelled: false,
                    images: Vec::new(),
                });
            }
            let stop = Cancellation::new();
            let exec_host = host.for_execution(&stop).unwrap_or_else(|| host.clone());
            let request = RunRequest {
                code: call.code.clone(),
                functions: self.functions.clone(),
                limits: limits.clone(),
                cancel: stop.clone(),
            };
            let run = run_future(runtime, request, exec_host);
            return match host.background(spec, run, stop) {
                Ok(job_id) => {
                    let content = background_started(&job_id, &call.title, &call.machine);
                    events.event(EngineEvent::ToolFinished {
                        id: tool_call.id.clone(),
                        output: content.clone(),
                        ok: true,
                        duration_ms: 0,
                        error: None,
                    });
                    Ran::Done(Executed {
                        content,
                        is_error: false,
                        cancelled: false,
                        images: Vec::new(),
                    })
                }
                Err(error) => {
                    let content =
                        format!("The call was refused: {}.\nNothing ran.", error.message);
                    events.event(EngineEvent::ToolFinished {
                        id: tool_call.id.clone(),
                        output: content.clone(),
                        ok: false,
                        duration_ms: 0,
                        error: Some(error.message.clone()),
                    });
                    Ran::Done(Executed {
                        content,
                        is_error: true,
                        cancelled: false,
                        images: Vec::new(),
                    })
                }
            };
        }

        // A host that can keep a script running gets a fresh stop signal for
        // each execution: Stop and a new message move the script to the
        // background rather than killing it, and only the job's own stop ends
        // it. A host that cannot keeps the old rule — the turn's cancel reaches
        // the script, and the engine waits for it to come back.
        let detachable = host.supports_background() && input.steer.is_some();
        let stop = if host.supports_background() {
            Cancellation::new()
        } else {
            input.cancel.clone()
        };
        let exec_host = host.for_execution(&stop).unwrap_or_else(|| host.clone());
        let request = RunRequest {
            code: call.code.clone(),
            functions: self.functions.clone(),
            limits: limits.clone(),
            cancel: stop.clone(),
        };
        let mut run = run_future(runtime, request, exec_host);

        // Wait for the script, unless the turn is stopped or steered first.
        // The script is left running either way: `run` is still pollable here.
        let mut detached_by: Option<bool> = None; // Some(true) = Stop, Some(false) = a message
        let mut finished: Option<Execution> = None;
        loop {
            if detachable {
                if input.cancel.is_cancelled() {
                    detached_by = Some(true);
                    break;
                }
                if input.steer.as_ref().is_some_and(|steer| steer.has_items()) {
                    detached_by = Some(false);
                    break;
                }
                let steer = input.steer.as_ref().expect("detachable has an inbox");
                let ready = steer.ready();
                futures_util::pin_mut!(ready);
                match futures_util::future::select(run.as_mut(), ready).await {
                    futures_util::future::Either::Left((execution, _)) => {
                        finished = Some(execution);
                        break;
                    }
                    futures_util::future::Either::Right(_) => continue,
                }
            } else {
                finished = Some(run.as_mut().await);
                break;
            }
        }

        let execution = match (finished, detached_by) {
            (Some(execution), _) => execution,
            (None, Some(by_stop)) => {
                // The script was still running when the turn was steered or
                // stopped. It keeps running as a background job, on its own stop
                // signal; its result arrives as a note when it ends.
                return match host.background(spec, run, stop.clone()) {
                    Ok(job_id) => {
                        let content = if by_stop {
                            background_on_stop(&job_id, &call.title)
                        } else {
                            background_on_steer(&job_id, &call.title)
                        };
                        events.event(EngineEvent::ToolFinished {
                            id: tool_call.id.clone(),
                            output: content.clone(),
                            ok: true,
                            duration_ms: 0,
                            error: None,
                        });
                        let executed = Executed {
                            content,
                            is_error: false,
                            cancelled: false,
                            images: Vec::new(),
                        };
                        if by_stop {
                            Ran::Stopped(executed)
                        } else {
                            Ran::Steered(executed)
                        }
                    }
                    Err(error) => {
                        // The host said it could take the script and then could
                        // not: the run was handed over and dropped, so the only
                        // honest answer is the stop signal and the sentence
                        // saying nothing of it is kept.
                        stop.cancel();
                        let content = format!(
                            "The script was stopped: it could not be moved to the background ({}).\nNothing from it is kept.",
                            error.message
                        );
                        events.event(EngineEvent::ToolFinished {
                            id: tool_call.id.clone(),
                            output: content.clone(),
                            ok: false,
                            duration_ms: 0,
                            error: Some(error.message.clone()),
                        });
                        let executed = Executed {
                            content,
                            is_error: true,
                            cancelled: true,
                            images: Vec::new(),
                        };
                        if by_stop {
                            Ran::Stopped(executed)
                        } else {
                            Ran::Steered(executed)
                        }
                    }
                };
            }
            (None, None) => unreachable!("a script that neither finished nor detached"),
        };

        Ran::Done(finish_execution(tool_call, &execution, &limits, host, events, false))
    }

    fn resolve_limits(&self, call: &ExecuteCode) -> Limits {
        let max_output_bytes = call
            .max_output_bytes
            .unwrap_or(self.config.default_output_bytes)
            .min(self.config.max_output_bytes);
        let max_output_lines = call
            .max_output_lines
            .unwrap_or(self.config.default_output_lines)
            .min(self.config.max_output_lines);

        Limits {
            timeout: call.timeout,
            max_output_bytes,
            max_output_lines,
            memory_bytes: self.config.memory_bytes,
            stack_bytes: self.config.stack_bytes,
            max_host_calls: self.config.max_host_calls,
        }
    }
}

/// What the host decided just before a model round.
#[derive(Clone, Debug, Default)]
pub struct RoundUpdate {
    /// The host folded the conversation in the store: rebuild the history from
    /// `TurnInput::reload` and drop the rounds accumulated since the last
    /// rebuild.
    pub reload: bool,
    /// A trailing message for this one request, such as the near-threshold
    /// compaction reminder. It is never stored and never replayed next round.
    pub trailing: Option<Message>,
}

/// A future returned by a host's per-round check.
#[cfg(not(target_arch = "wasm32"))]
pub type RoundFuture = Pin<Box<dyn Future<Output = RoundUpdate> + Send + 'static>>;
#[cfg(target_arch = "wasm32")]
pub type RoundFuture = Pin<Box<dyn Future<Output = RoundUpdate> + 'static>>;

/// Called at the top of every model round, before the request is built. The
/// host can fold a conversation that reached the automatic threshold (async,
/// because the summary is its own model call) and attach one ephemeral trailing
/// message for the request.
#[cfg(not(target_arch = "wasm32"))]
pub type RoundHook = Arc<dyn Fn() -> RoundFuture + Send + Sync>;
#[cfg(target_arch = "wasm32")]
pub type RoundHook = Arc<dyn Fn() -> RoundFuture>;

pub struct TurnInput {
    pub messages: Vec<Message>,
    pub cancel: Cancellation,
    /// How to read the conversation again after a tool rewrote it, or `None` on a
    /// host that cannot.
    ///
    /// The agent may fold its own context with `context.compact`. That is a
    /// rewrite of the conversation the engine is holding, so the engine asks its
    /// caller for the messages as they now stand and drops the rounds it had
    /// accumulated — they are inside the summary the agent wrote. Without this,
    /// a fold during a long run would only take effect at the next turn, which is
    /// exactly when it is too late to matter.
    pub reload: Option<Reload>,
    /// Messages that arrive while the turn runs — the person's next message, a
    /// note from a finished background job. The host pushes them here and wakes
    /// the inbox when the turn is stopped; the engine appends them to the
    /// history between steps. `None` on a host that cannot steer a running
    /// turn: the message then waits for the next turn.
    pub steer: Option<SteerHandle>,
    /// Host check run at the top of every round, after steering messages are
    /// taken and before the request is built. `None` on a host with nothing
    /// to do between rounds.
    pub before_round: Option<RoundHook>,
}

/// The conversation as the stored chat now reads it.
pub type Reload = Arc<dyn Fn() -> Vec<Message> + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnStop {
    End,
    Cancelled,
    /// The model kept asking for scripts until the ceiling in [`EngineConfig`]
    /// — which is `None` unless a deployment set one. The messages are still
    /// returned so the caller can save what happened.
    StepLimit,
}

#[derive(Clone, Debug)]
pub struct TurnOutcome {
    /// Only the messages this turn appended: assistant replies and tool results.
    pub messages: Vec<Message>,
    /// The sum of every round's usage: what the turn spent.
    pub usage: Usage,
    /// Input tokens the last completed round carried — the size of the context
    /// the model last answered from. Zero when no round completed.
    pub context_tokens: u64,
    /// Milliseconds the provider's streams were in flight, summed over the
    /// rounds. Time a script spent running is not part of it.
    pub stream_ms: u64,
    pub stop: TurnStop,
}

#[derive(Clone, Debug)]
pub enum EngineError {
    /// The model call failed. The messages from the rounds that did finish are
    /// returned with it: a tool may already have changed a file, and dropping
    /// that round would make the transcript claim the work never happened.
    Model {
        error: ModelError,
        messages: Vec<Message>,
    },
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Model { error, .. } => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for EngineError {}

struct Executed {
    content: String,
    is_error: bool,
    cancelled: bool,
    images: Vec<HostImage>,
}

/// What one `execute_code` call did.
enum Ran {
    /// The script ran to its end (or failed to parse, or was refused).
    Done(Executed),
    /// A new message arrived while the script was running: it was moved to the
    /// background and the round's remaining calls are skipped.
    Steered(Executed),
    /// Stop was pressed while the script was running: it was moved to the
    /// background and the turn is over.
    Stopped(Executed),
}

/// True when an assistant message says something worth keeping: text, or the
/// thinking that produced it.
fn said_something(message: &Message) -> bool {
    !message.content.trim().is_empty()
        || message
            .reasoning
            .as_deref()
            .is_some_and(|text| !text.trim().is_empty())
}

/// The script's own future, owned by the host that finishes it. The runtime is
/// held by the future so it outlives the call that started it.
fn run_future(
    runtime: Arc<dyn CodeRuntime>,
    request: RunRequest,
    host: Arc<dyn Host>,
) -> ExecutionFuture {
    Box::pin(async move {
        let runtime = runtime;
        runtime.run(request, host).await
    })
}

/// Shape one finished execution as the tool result the model reads, and tell
/// the window the script ended.
fn finish_execution(
    tool_call: &ToolCall,
    execution: &Execution,
    limits: &Limits,
    host: &Arc<dyn Host>,
    events: &dyn EventSink,
    stopped: bool,
) -> Executed {
    let context = execution.context.clone().unwrap_or_else(|| host.context());
    let content = format_execution(execution, limits, &context);
    events.event(EngineEvent::ToolFinished {
        id: tool_call.id.clone(),
        output: content.clone(),
        ok: !execution.is_error(),
        duration_ms: execution.duration.as_millis() as u64,
        error: execution.error.as_ref().map(|error| error.message.clone()),
    });
    let cancelled = stopped
        || execution
            .error
            .as_ref()
            .is_some_and(|error| error.kind == ScriptErrorKind::Cancelled);
    Executed {
        content,
        is_error: execution.is_error(),
        cancelled,
        images: execution.images.clone(),
    }
}

/// What the model reads when it asked for a script in the background.
fn background_started(job_id: &str, title: &str, machine: &str) -> String {
    format!(
        "Started \"{title}\" on {machine} in the background as job {job_id}.\nIt keeps running on its own `timeout` after this round, and its result will arrive as a note in this conversation when it finishes. Use `jobs.wait({{ id: \"{job_id}\" }})` to wait for it now, `jobs.get({{ id }})` or `jobs.list()` to inspect it, and `jobs.stop({{ id }})` to stop it."
    )
}

/// What the model reads when a new message moved its running script aside.
fn background_on_steer(job_id: &str, title: &str) -> String {
    format!(
        "A new message from the user arrived while this script was still running (\"{title}\"), so it was moved to the background as job {job_id}. It keeps running; its result will arrive as a note when it finishes. Use `jobs.wait({{ id: \"{job_id}\" }})` if you need it before answering."
    )
}

/// What the model reads when Stop moved its running script aside.
fn background_on_stop(job_id: &str, title: &str) -> String {
    format!(
        "The turn was stopped while this script was still running (\"{title}\"), so it was moved to the background as job {job_id} instead of being killed. It keeps running; its result will arrive as a note when it finishes, and `jobs.stop({{ id: \"{job_id}\" }})` stops it."
    )
}

/// What a rebuilt history starts with when a call folded the conversation. It is
/// engine-only: it is not stored, so the next turn begins from the summary itself.
const COMPACTED: &str = "Your conversation was folded into a summary at your request. The messages before it are no longer in this request; they are still stored, and `chats.read` on this conversation returns them. Carry on with the work.";
const AUTO_COMPACTED: &str = "Hook folded the older turns of this conversation into the summary above because it reached the automatic compaction threshold. Carry on with the work from the summary; the messages it replaced are still stored, and `chats.read` on this conversation returns them.";

fn refused(error: ToolError) -> Executed {
    Executed {
        content: format!("The call was refused: {}\nNothing ran.", error.message),
        is_error: true,
        cancelled: false,
        images: Vec::new(),
    }
}

/// Shape one execution as the text a tool result (or a finished background
/// job's note) carries: stdout, the returned value, stderr, any error and the
/// machine tag, clipped to the limits in force.
pub fn format_execution(execution: &Execution, limits: &Limits, context: &HostContext) -> String {
    let mut output = String::new();

    if !execution.stdout.is_empty() {
        output.push_str(execution.stdout.trim_end());
        output.push('\n');
    }

    if let Some(value) = &execution.value {
        let rendered = render_value(value);
        let (rendered, clipped) = clip_text(&rendered, limits.max_output_bytes);
        output.push_str(&rendered);
        if clipped {
            output.push_str("\n[return value truncated]");
        }
        output.push('\n');
    }

    if !execution.stderr.is_empty() {
        output.push_str("[stderr]\n");
        output.push_str(execution.stderr.trim_end());
        output.push('\n');
    }

    if execution.truncated {
        output.push_str(&format!(
            "[output truncated at {} bytes / {} lines]\n",
            limits.max_output_bytes, limits.max_output_lines
        ));
    }

    if let Some(error) = &execution.error {
        output.push_str(&error.to_string());
        output.push('\n');
        if let Some(call) = &error.last_call {
            output.push_str(&format!("last host call: {call}\n"));
        }
    }

    if output.is_empty() {
        output.push_str("(the script produced no output and returned nothing)\n");
    }

    output.push_str(&tag(context));
    output
}

fn render_value(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "null".into(),
        Value::Bool(boolean) => boolean.to_string(),
        Value::Number(number) => number.to_string(),
        _ => serde_json::to_string_pretty(value).unwrap_or_else(|_| value.to_string()),
    }
}

fn clip_text(text: &str, max_bytes: usize) -> (String, bool) {
    if text.len() <= max_bytes {
        return (text.to_string(), false);
    }
    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

fn tag(context: &HostContext) -> String {
    match context.directory.as_deref().map(str::trim) {
        Some(directory) if !directory.is_empty() => {
            format!("[ran on {} · {}]", context.machine, directory)
        }
        _ => format!("[ran on {}]", context.machine),
    }
}