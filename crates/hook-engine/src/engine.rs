//! The loop.
//!
//! One model round either answers or asks for a script. A script runs on the
//! machine it names; its result is a tool message; the next round reads it.
//! Nothing else happens here.

use std::fmt;
use std::sync::Arc;

use hook_code::{
    Cancellation, Execution, Host, HostContext, HostImage, Limits, RunRequest, ScriptErrorKind,
};
use serde_json::Value;

use crate::events::{EngineEvent, EventSink};
use crate::message::{ImagePart, Message, ToolCall};
use crate::model::{Model, ModelError, Request, Usage};
use crate::runtime::RuntimeBook;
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
        input: TurnInput,
        host: Arc<dyn Host>,
        events: &dyn EventSink,
    ) -> Result<TurnOutcome, EngineError> {
        let mut history = input.messages;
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
            round += 1;

            let request = Request {
                system: self.system.clone(),
                messages: history.clone(),
                tools: vec![tool::schema()],
            };

            let completion = match self.model.complete(&request, events, &input.cancel).await {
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

            usage.add(completion.usage);
            stream_ms = stream_ms.saturating_add(completion.stream_ms);
            context_tokens = completion.usage.input_tokens;
            events.event(EngineEvent::Usage(completion.usage));

            let message = completion.message;
            let calls = message.tool_calls.clone();
            history.push(message.clone());
            appended.push(message);

            if calls.is_empty() {
                return Ok(TurnOutcome {
                    messages: appended,
                    usage,
                    context_tokens,
                    stream_ms,
                    stop: TurnStop::End,
                });
            }

            let mut folded = false;
            for call in calls {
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

                let executed = self
                    .execute(&call, &host, &input.cancel, events)
                    .await;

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

                let result = Message::tool_result(call.id, executed.content, executed.is_error);
                history.push(result.clone());
                appended.push(result);

                for image in &executed.images {
                    let message = Message::user(image.caption.clone()).with_images(vec![ImagePart {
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
        cancel: &Cancellation,
        events: &dyn EventSink,
    ) -> Executed {
        let call = match ExecuteCode::parse(&tool_call.arguments) {
            Ok(call) => call,
            Err(error) => return refused(error),
        };

        events.event(EngineEvent::ToolStarted {
            id: tool_call.id.clone(),
            name: tool_call.name.clone(),
            arguments: tool_call.arguments.clone(),
            machine: call.machine.clone(),
            title: call.title.clone(),
        });

        let limits = self.resolve_limits(&call);
        let request = RunRequest {
            code: call.code,
            functions: self.functions.clone(),
            limits: limits.clone(),
            cancel: cancel.clone(),
        };

        let runtime = self.runtime.runtime_for(&call.machine);
        let execution = runtime.run(request, host.clone()).await;
        let context = execution.context.clone().unwrap_or_else(|| host.context());
        let content = format_execution(&execution, &limits, &context);
        events.event(EngineEvent::ToolFinished {
            id: tool_call.id.clone(),
            output: content.clone(),
            ok: !execution.is_error(),
            duration_ms: execution.duration.as_millis() as u64,
            error: execution
                .error
                .as_ref()
                .map(|error| error.message.clone()),
        });

        let cancelled = execution
            .error
            .as_ref()
            .is_some_and(|error| error.kind == ScriptErrorKind::Cancelled);

        Executed {
            content,
            is_error: execution.is_error(),
            cancelled,
            images: execution.images,
        }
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

/// What a rebuilt history starts with when a call folded the conversation. It is
/// engine-only: it is not stored, so the next turn begins from the summary itself.
const COMPACTED: &str = "Your conversation was folded into a summary at your request. The messages before it are no longer in this request; they are still stored, and `chats.read` on this conversation returns them. Carry on with the work.";

fn refused(error: ToolError) -> Executed {
    Executed {
        content: format!("The call was refused: {}\nNothing ran.", error.message),
        is_error: true,
        cancelled: false,
        images: Vec::new(),
    }
}

fn format_execution(execution: &Execution, limits: &Limits, context: &HostContext) -> String {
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