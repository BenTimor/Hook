use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use hook_code::mock::MockRuntime;
use hook_code::{
    Cancellation, CodeRuntime, Execution, Host, HostContext, HostError, RunRequest,
    ScriptErrorKind,
};
use hook_code::{BackgroundSpec, ExecutionFuture};
use hook_engine::{
    Completion, Engine, EngineConfig, EngineError, EngineEvent, EventSink, FixedRuntime, Message,
    Model, ModelError, NoopSink, Request, RoundFuture, RoundHook, RoundUpdate, ScriptedModel, Steer,
    SteerHandle, StopReason, TurnInput, TurnStop, Usage,
};
use serde_json::{json, Value};

struct TestHost {
    context: HostContext,
}

impl Host for TestHost {
    fn call(&self, _name: &str, _args: &Value) -> Result<Value, HostError> {
        Ok(Value::Null)
    }

    fn context(&self) -> HostContext {
        self.context.clone()
    }

    fn accepts(&self, machine: &str) -> bool {
        machine == self.context.machine
    }
}

fn host() -> Arc<dyn Host> {
    Arc::new(TestHost {
        context: HostContext {
            machine: "Ben's laptop".into(),
            platform: "windows".into(),
            directory: Some("C:\\Hook".into()),
        },
    })
}

fn engine(model: Arc<ScriptedModel>, runtime: Arc<dyn CodeRuntime>) -> Engine {
    Engine::new(
        model,
        Arc::new(FixedRuntime(runtime)),
        EngineConfig::default(),
        "SYSTEM".into(),
        vec!["fs.read".into()],
    )
}

fn call(id: &str, code: &str) -> Completion {
    Completion::call(
        "",
        id,
        json!({
            "machine": "Ben's laptop",
            "title": "Checking the thing",
            "code": code,
            "timeout": 30
        }),
    )
}

fn input() -> TurnInput {
    TurnInput {
        messages: vec![Message::user("do the thing")],
        cancel: Cancellation::new(),
        reload: None,
        steer: None,
        before_round: None,
    }
}

fn steered_input(steer: SteerHandle) -> TurnInput {
    TurnInput {
        messages: vec![Message::user("do the thing")],
        cancel: Cancellation::new(),
        reload: None,
        steer: Some(steer),
        before_round: None,
    }
}

#[derive(Default)]
struct Events(Mutex<Vec<EngineEvent>>);

impl EventSink for Events {
    fn event(&self, event: EngineEvent) {
        self.0.lock().unwrap().push(event);
    }
}

#[test]
fn a_question_is_answered_without_running_anything() {
    let model = Arc::new(ScriptedModel::new(vec![Completion::text("The answer.")]));
    let runtime = Arc::new(MockRuntime::new(Vec::new()));
    let engine = engine(model.clone(), runtime.clone());

    let outcome = futures::executor::block_on(engine.run(input(), host(), &NoopSink)).unwrap();

    assert_eq!(outcome.stop, TurnStop::End);
    assert_eq!(outcome.messages.len(), 1);
    assert_eq!(outcome.messages[0].content, "The answer.");
    assert!(runtime.requests().is_empty());

    let requests = model.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].system, "SYSTEM");
    assert_eq!(requests[0].tools.len(), 1);
    assert_eq!(requests[0].tools[0].name, "execute_code");
}

#[test]
fn a_script_runs_and_its_result_is_a_tool_message() {
    let model = Arc::new(ScriptedModel::new(vec![
        call("call-1", "return 42"),
        Completion::text("Done."),
    ]));
    let runtime = Arc::new(MockRuntime::new(vec![Execution::ok(
        Some(json!(42)),
        "hello\n".into(),
        String::new(),
    )]));
    let engine = engine(model.clone(), runtime.clone());
    let events = Events::default();

    let outcome = futures::executor::block_on(engine.run(input(), host(), &events)).unwrap();

    assert_eq!(outcome.stop, TurnStop::End);
    assert_eq!(outcome.messages.len(), 3);
    assert_eq!(outcome.messages[1].role, hook_engine::Role::Tool);
    let events = events.0.lock().unwrap();
    let started = events
        .iter()
        .find_map(|event| match event {
            EngineEvent::ToolStarted {
                id,
                name,
                arguments,
                machine,
                title,
            } => Some((id, name, arguments, machine, title)),
            _ => None,
        })
        .expect("a started event");
    assert_eq!(started.0, "call-1");
    assert_eq!(started.1, "execute_code");
    assert_eq!(started.2["machine"], "Ben's laptop");
    assert_eq!(started.3, "Ben's laptop");
    assert_eq!(started.4, "Checking the thing");
    let finished = events
        .iter()
        .find_map(|event| match event {
            EngineEvent::ToolFinished { id, output, ok, .. } => Some((id, output, ok)),
            _ => None,
        })
        .expect("a finished event");
    assert_eq!(finished.0, "call-1");
    assert!(finished.2);
    assert!(finished.1.contains("hello"), "{}", finished.1);
    let result = outcome.messages[1]
        .tool_result
        .as_ref()
        .expect("a tool result");
    assert!(!result.is_error);
    assert!(result.content.contains("hello"), "{}", result.content);
    assert!(result.content.contains("42"), "{}", result.content);
    assert!(
        result.content.contains("[ran on Ben's laptop · C:\\Hook]"),
        "{}",
        result.content
    );

    let runs = runtime.requests();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].code, "return 42");
    assert_eq!(runs[0].limits.timeout.as_secs(), 30);
    assert!(runs[0].functions.contains(&"fs.read".to_string()));
}

#[test]
fn the_prefix_grows_only_by_appending() {
    let model = Arc::new(ScriptedModel::new(vec![
        call("call-1", "return 1"),
        Completion::text("Done."),
    ]));
    let runtime = Arc::new(MockRuntime::new(vec![Execution::ok(None, String::new(), String::new())]));
    let engine = engine(model.clone(), runtime);

    futures::executor::block_on(engine.run(input(), host(), &NoopSink)).unwrap();

    let requests = model.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].system, requests[1].system);
    assert_eq!(requests[0].messages.len(), 1);
    assert_eq!(requests[1].messages.len(), 3);
    assert_eq!(requests[1].messages[0], requests[0].messages[0]);
    assert_eq!(requests[1].messages[1].tool_calls[0].id, "call-1");
}

#[test]
fn a_missing_timeout_is_refused_without_running_anything() {
    let model = Arc::new(ScriptedModel::new(vec![
        Completion::call(
            "",
            "call-1",
            json!({ "machine": "Ben's laptop", "title": "Checking the thing", "code": "return 1" }),
        ),
        Completion::text("I will name a timeout."),
    ]));
    let runtime = Arc::new(MockRuntime::new(Vec::new()));
    let engine = engine(model, runtime.clone());

    let outcome = futures::executor::block_on(engine.run(input(), host(), &NoopSink)).unwrap();

    assert_eq!(outcome.messages.len(), 3);
    let result = outcome.messages[1].tool_result.as_ref().unwrap();
    assert!(result.is_error);
    assert!(result.content.contains("timeout"), "{}", result.content);
    assert!(result.content.contains("Nothing ran"), "{}", result.content);
    assert!(runtime.requests().is_empty());
}

#[test]
fn cancellation_before_the_first_round_returns_no_messages() {
    let model = Arc::new(ScriptedModel::new(vec![Completion::text("never")]));
    let runtime = Arc::new(MockRuntime::new(Vec::new()));
    let engine = engine(model.clone(), runtime);

    let mut input = input();
    input.cancel.cancel();

    let outcome = futures::executor::block_on(engine.run(input, host(), &NoopSink)).unwrap();
    assert_eq!(outcome.stop, TurnStop::Cancelled);
    assert!(outcome.messages.is_empty());
    assert!(model.requests().is_empty());
}

struct CancellingRuntime {
    cancel: Cancellation,
}

#[async_trait]
impl CodeRuntime for CancellingRuntime {
    async fn run(&self, _request: RunRequest, _host: Arc<dyn Host>) -> Execution {
        self.cancel.cancel();
        Execution::failed(ScriptErrorKind::Cancelled, "the turn was stopped")
    }
}

#[test]
fn a_script_stopped_mid_run_keeps_what_happened() {
    let cancel = Cancellation::new();
    let model = Arc::new(ScriptedModel::new(vec![call("call-1", "while (true) {}")]));
    let runtime = Arc::new(CancellingRuntime {
        cancel: cancel.clone(),
    });
    let engine = engine(model, runtime);

    let input = TurnInput {
        messages: vec![Message::user("go")],
        cancel,
        reload: None,
        steer: None,
        before_round: None,
    };
    let outcome = futures::executor::block_on(engine.run(input, host(), &NoopSink)).unwrap();

    assert_eq!(outcome.stop, TurnStop::Cancelled);
    assert_eq!(outcome.messages.len(), 2);
    assert!(outcome.messages[1].tool_result.as_ref().unwrap().is_error);
}

#[test]
fn the_step_limit_is_part_of_the_outcome() {
    let model = Arc::new(ScriptedModel::new(vec![call("call-1", "return 1")]));
    let runtime = Arc::new(MockRuntime::new(vec![Execution::ok(None, String::new(), String::new())]));
    let mut engine = engine(model, runtime);
    engine.config.max_steps = Some(1);

    let outcome = futures::executor::block_on(engine.run(input(), host(), &NoopSink)).unwrap();
    assert_eq!(outcome.stop, TurnStop::StepLimit);
    assert_eq!(outcome.messages.len(), 2);
}

/// 32 rounds used to be the build's own ceiling, and a real task ran into it
/// mid-way through. A turn has no ceiling unless a deployment asks for one.
#[test]
fn a_turn_has_no_round_ceiling_of_its_own() {
    let mut script: Vec<Completion> = (0..40)
        .map(|round| call(&format!("call-{round}"), "return 1"))
        .collect();
    script.push(Completion::text("done"));
    let model = Arc::new(ScriptedModel::new(script));
    let runtime = Arc::new(MockRuntime::new(
        (0..40)
            .map(|_| Execution::ok(None, String::new(), String::new()))
            .collect(),
    ));

    let outcome = futures::executor::block_on(engine(model, runtime).run(input(), host(), &NoopSink)).unwrap();

    assert_eq!(outcome.stop, TurnStop::End);
    // 40 calls, 40 results, and the answer that ended it.
    assert_eq!(outcome.messages.len(), 81);
}

#[test]
fn output_overrides_are_clamped_to_the_configuration() {
    let model = Arc::new(ScriptedModel::new(vec![
        Completion::call(
            "",
            "call-1",
            json!({
                "machine": "Ben's laptop",
                "title": "Checking the thing",
                "code": "return 1",
                "timeout": 30,
                "max_output_bytes": 999_999_999u64,
                "max_output_lines": 999_999_u64
            }),
        ),
        Completion::text("done"),
    ]));
    let runtime = Arc::new(MockRuntime::new(vec![Execution::ok(None, String::new(), String::new())]));
    let mut engine = engine(model, runtime.clone());
    engine.config.max_output_bytes = 100;
    engine.config.max_output_lines = 7;

    futures::executor::block_on(engine.run(input(), host(), &NoopSink)).unwrap();

    let runs = runtime.requests();
    assert_eq!(runs[0].limits.max_output_bytes, 100);
    assert_eq!(runs[0].limits.max_output_lines, 7);
}

#[test]
fn a_failed_script_is_an_error_the_model_can_recover_from() {
    let model = Arc::new(ScriptedModel::new(vec![
        call("call-1", "const x: = 1"),
        Completion::text("I fixed it."),
    ]));
    let runtime = Arc::new(MockRuntime::new(vec![Execution::failed(
        ScriptErrorKind::Syntax,
        "Unexpected token",
    )]));
    let engine = engine(model, runtime);

    let outcome = futures::executor::block_on(engine.run(input(), host(), &NoopSink)).unwrap();

    let result = outcome.messages[1].tool_result.as_ref().unwrap();
    assert!(result.is_error);
    assert!(
        result.content.contains("Syntax error: Unexpected token"),
        "{}",
        result.content
    );
    assert!(
        result.content.contains("[ran on Ben's laptop"),
        "{}",
        result.content
    );
}

#[test]
fn the_model_may_run_two_scripts_in_one_turn() {
    let model = Arc::new(ScriptedModel::new(vec![
        call("call-1", "return 1"),
        call("call-2", "return 2"),
        Completion::text("Both."),
    ]));
    let runtime = Arc::new(MockRuntime::new(vec![
        Execution::ok(Some(json!(1)), String::new(), String::new()),
        Execution::ok(Some(json!(2)), String::new(), String::new()),
    ]));
    let engine = engine(model.clone(), runtime.clone());

    let outcome = futures::executor::block_on(engine.run(input(), host(), &NoopSink)).unwrap();

    assert_eq!(outcome.messages.len(), 5);
    assert_eq!(runtime.requests().len(), 2);
    assert_eq!(model.requests().len(), 3);
    assert_eq!(model.requests()[2].messages.len(), 5);
}

#[test]
fn usage_is_summed_across_rounds() {
    let first = call("call-1", "return 1").with_usage(Usage {
        input_tokens: 10,
        output_tokens: 2,
        cached_input_tokens: 5,
    });
    let second = Completion::text("Done.").with_usage(Usage {
        input_tokens: 20,
        output_tokens: 3,
        cached_input_tokens: 15,
    });
    let model = Arc::new(ScriptedModel::new(vec![first, second]));
    let runtime = Arc::new(MockRuntime::new(vec![Execution::ok(None, String::new(), String::new())]));
    let engine = engine(model, runtime);

    let outcome = futures::executor::block_on(engine.run(input(), host(), &NoopSink)).unwrap();
    assert_eq!(
        outcome.usage,
        Usage {
            input_tokens: 30,
            output_tokens: 5,
            cached_input_tokens: 20,
        }
    );
}

/// The turn's average speed is only honest if it counts the provider's stream
/// and nothing else: the engine sums each round's stream time, and remembers the
/// last round's input tokens as the context the model last answered from.
#[test]
fn stream_time_is_summed_and_the_last_round_sets_the_context() {
    let first = call("call-1", "return 1")
        .with_usage(Usage {
            input_tokens: 100,
            output_tokens: 20,
            cached_input_tokens: 0,
        })
        .with_stream_ms(1_500);
    let second = Completion::text("Done.")
        .with_usage(Usage {
            input_tokens: 250,
            output_tokens: 30,
            cached_input_tokens: 0,
        })
        .with_stream_ms(2_000);
    let model = Arc::new(ScriptedModel::new(vec![first, second]));
    let runtime = Arc::new(MockRuntime::new(vec![Execution::ok(None, String::new(), String::new())]));
    let engine = engine(model, runtime);

    let outcome = futures::executor::block_on(engine.run(input(), host(), &NoopSink)).unwrap();
    // Script time between the rounds is outside both numbers.
    assert_eq!(outcome.stream_ms, 3_500);
    assert_eq!(outcome.context_tokens, 250, "the last request's input, not the sum");
    assert_eq!(outcome.usage.output_tokens, 50);
}

#[test]
fn the_model_failing_is_an_engine_error() {
    let model = Arc::new(ScriptedModel::new(Vec::new()));
    let runtime = Arc::new(MockRuntime::new(Vec::new()));
    let engine = engine(model, runtime);

    let error = futures::executor::block_on(engine.run(input(), host(), &NoopSink)).unwrap_err();
    assert!(matches!(error, EngineError::Model { .. }), "{error:?}");
}

/// A host that folded the conversation. The flag is the only thing an execution
/// leaves behind; reading it is what makes the engine ask for the chat again.
struct FoldingHost {
    rewritten: Arc<std::sync::atomic::AtomicBool>,
}

impl Host for FoldingHost {
    fn call(&self, _name: &str, _args: &Value) -> Result<Value, HostError> {
        Ok(Value::Null)
    }

    fn take_rewrite(&self) -> bool {
        self.rewritten
            .swap(false, std::sync::atomic::Ordering::SeqCst)
    }

    fn accepts(&self, _machine: &str) -> bool {
        true
    }
}

/// The round that folds takes effect at once: the messages the engine had
/// accumulated are inside the summary the agent wrote, so the request after it is
/// built from the store, and the turn carries on instead of starting over.
#[test]
fn a_call_that_folds_the_conversation_rebuilds_the_history() {
    let model = Arc::new(ScriptedModel::new(vec![
        call("call-1", "return 1"),
        call("call-2", "await context.compact({ summary: 'we read the file' })"),
        Completion::text("Done."),
    ]));
    let rewritten = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let runtime = Arc::new(FoldingRuntime {
        rounds: std::sync::atomic::AtomicUsize::new(0),
        rewritten: rewritten.clone(),
    });
    let engine = engine(model.clone(), runtime);

    let mut input = input();
    // What the caller reads back: the summary and the turns kept after the cut.
    input.reload = Some(Arc::new(|| {
        vec![
            Message::system("we read the file"),
            Message::user("do the thing"),
        ]
    }));
    let host: Arc<dyn Host> = Arc::new(FoldingHost { rewritten });

    let outcome = futures::executor::block_on(engine.run(input, host, &NoopSink)).unwrap();

    // Three rounds, and the third one saw the rebuilt history instead of the
    // turn's own two: the assistant message that asked for the fold is gone with
    // the rounds it belonged to.
    let requests = model.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[2].messages.len(), 3, "{:?}", requests[2].messages);
    assert_eq!(requests[2].messages[0], Message::system("we read the file"));
    assert_eq!(requests[2].messages[1], Message::user("do the thing"));
    assert!(
        requests[2].messages[2].content.contains("folded into a summary"),
        "{:?}",
        requests[2].messages[2]
    );
    assert!(
        !requests[2]
            .messages
            .iter()
            .any(|message| !message.tool_calls.is_empty()),
        "the round that folded is not replayed"
    );
    // What the product saves is only what happened after the fold: the answer.
    assert_eq!(outcome.stop, TurnStop::End);
    assert_eq!(outcome.messages.len(), 1);
    assert_eq!(outcome.messages[0].content, "Done.");
}

struct FoldingRuntime {
    rounds: std::sync::atomic::AtomicUsize,
    rewritten: Arc<std::sync::atomic::AtomicBool>,
}

#[async_trait]
impl CodeRuntime for FoldingRuntime {
    async fn run(&self, _request: RunRequest, _host: Arc<dyn Host>) -> Execution {
        // The second script is the one that folds itself.
        if self.rounds.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
            self.rewritten
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
        Execution::ok(None, String::new(), String::new())
    }
}

/// A host's per-round hook can fold the conversation and attach a notice or
/// reminder for the request it is about to send; the engine rebuilds from the
/// store, drops the absorbed rounds, and still returns only what happened after.
#[test]
fn a_round_hook_can_reload_and_attach_a_trailing_message() {
    let model = Arc::new(ScriptedModel::new(vec![
        call("call-1", "return 1"),
        Completion::text("Done."),
    ]));
    let runtime = Arc::new(MockRuntime::new(vec![Execution::ok(
        None,
        String::new(),
        String::new(),
    )]));
    let engine = engine(model.clone(), runtime);
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = calls.clone();
    let before_round: RoundHook = Arc::new(move || {
        let round = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let future: RoundFuture = Box::pin(async move {
            if round == 0 {
                RoundUpdate::default()
            } else {
                RoundUpdate {
                    reload: true,
                    trailing: Some(Message::system("near threshold")),
                }
            }
        });
        future
    });
    let mut input = input();
    input.reload = Some(Arc::new(|| {
        vec![
            Message::system("the summary"),
            Message::user("do the thing"),
        ]
    }));
    input.before_round = Some(before_round);
    let events = Events::default();

    let outcome = futures::executor::block_on(engine.run(input, host(), &events)).unwrap();

    let requests = model.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].messages.len(), 1);
    assert_eq!(requests[1].messages.len(), 4, "{:?}", requests[1].messages);
    assert_eq!(requests[1].messages[0], Message::system("the summary"));
    assert_eq!(requests[1].messages[1], Message::user("do the thing"));
    assert!(
        requests[1].messages[2].content.contains("automatic compaction threshold"),
        "{:?}",
        requests[1].messages[2]
    );
    assert_eq!(requests[1].messages[3], Message::system("near threshold"));
    assert_eq!(outcome.stop, TurnStop::End);
    assert_eq!(outcome.messages.len(), 1);
    assert_eq!(outcome.messages[0].content, "Done.");
    let fresh = events
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|event| matches!(event, EngineEvent::Round { messages, fresh: true } if messages.is_empty()));
    assert!(fresh, "the fold is announced as a fresh checkpoint");
}

/// The trailing message rides on that one request only: it is never stored in
/// the engine's history and does not reappear on the next round.
#[test]
fn a_trailing_message_is_not_replayed_on_the_next_round() {
    let model = Arc::new(ScriptedModel::new(vec![
        call("call-1", "return 1"),
        Completion::text("Done."),
    ]));
    let runtime = Arc::new(MockRuntime::new(vec![Execution::ok(
        None,
        String::new(),
        String::new(),
    )]));
    let engine = engine(model.clone(), runtime);
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = calls.clone();
    let before_round: RoundHook = Arc::new(move || {
        let round = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let future: RoundFuture = Box::pin(async move {
            RoundUpdate {
                reload: false,
                trailing: (round == 0).then(|| Message::system("reminder")),
            }
        });
        future
    });
    let mut input = input();
    input.before_round = Some(before_round);

    let outcome = futures::executor::block_on(engine.run(input, host(), &NoopSink)).unwrap();

    let requests = model.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].messages.len(), 2);
    assert_eq!(requests[0].messages[1], Message::system("reminder"));
    assert_eq!(requests[1].messages.len(), 3, "{:?}", requests[1].messages);
    assert!(
        !requests[1]
            .messages
            .iter()
            .any(|message| message.content == "reminder"),
        "{:?}",
        requests[1].messages
    );
    assert_eq!(outcome.messages.len(), 3);
}

/// A finished round is reported to the host as the whole list so far: the
/// script's call and its result are in it, so a turn cut off before the next
/// model call can be continued from exactly there.
#[test]
fn each_finished_round_is_reported_as_a_checkpoint() {
    let model = Arc::new(ScriptedModel::new(vec![
        call("call-1", "return 1"),
        call("call-2", "return 2"),
        Completion::text("Done."),
    ]));
    let runtime = Arc::new(MockRuntime::new(vec![
        Execution::ok(Some(json!(1)), String::new(), String::new()),
        Execution::ok(Some(json!(2)), String::new(), String::new()),
    ]));
    let engine = engine(model.clone(), runtime);
    let events = Events::default();

    let outcome = futures::executor::block_on(engine.run(input(), host(), &events)).unwrap();
    assert_eq!(outcome.stop, TurnStop::End);

    let events = events.0.lock().unwrap();
    let checkpoints: Vec<usize> = events
        .iter()
        .filter_map(|event| match event {
            EngineEvent::Round { messages, fresh } => {
                assert!(!fresh);
                Some(messages.len())
            }
            _ => None,
        })
        .collect();
    // Two script rounds, and nothing for the answer round: there is no next
    // model call to resume, so the turn's own end is the end of it.
    assert_eq!(checkpoints, vec![2, 4]);
}

/// A model whose first answer is interrupted by a message the person typed.
struct SteeringModel {
    steer: SteerHandle,
    steps: Mutex<std::collections::VecDeque<Completion>>,
    requests: Mutex<Vec<Request>>,
}

#[async_trait]
impl Model for SteeringModel {
    async fn complete(
        &self,
        request: &Request,
        _events: &dyn EventSink,
        cancel: &Cancellation,
    ) -> Result<Completion, ModelError> {
        let first = {
            let mut requests = self.requests.lock().unwrap();
            requests.push(request.clone());
            requests.len() == 1
        };
        if first {
            // The person typed while the model was answering. A real adapter
            // hands back what it had said so far when its round is cancelled.
            self.steer.push(Message::user("actually do the other thing"));
            std::future::poll_fn(|cx| {
                if cancel.is_cancelled() {
                    std::task::Poll::Ready(())
                } else {
                    cx.waker().wake_by_ref();
                    std::task::Poll::Pending
                }
            })
            .await;
            let mut message = Message::assistant("Let me check");
            message.reasoning = Some("a thought".into());
            return Ok(Completion {
                message,
                usage: Usage::default(),
                stop: StopReason::Interrupted,
                stream_ms: 0,
            });
        }
        self.steps
            .lock()
            .unwrap()
            .pop_front()
            .ok_or_else(|| ModelError::Failed("the steering model ran out of steps".into()))
    }
}

#[test]
fn a_message_that_arrives_while_the_model_streams_cuts_the_round_and_is_answered() {
    let steer = Steer::new();
    let model = Arc::new(SteeringModel {
        steer: steer.clone(),
        steps: Mutex::new(
            vec![Completion::text("Done with the new thing.")].into(),
        ),
        requests: Mutex::new(Vec::new()),
    });
    let runtime = Arc::new(MockRuntime::new(Vec::new()));
    let engine = Engine::new(
        model.clone(),
        Arc::new(FixedRuntime(runtime)),
        EngineConfig::default(),
        "SYSTEM".into(),
        vec![],
    );
    let events = Events::default();

    let outcome = futures::executor::block_on(engine.run(steered_input(steer), host(), &events)).unwrap();

    assert_eq!(outcome.stop, TurnStop::End);
    // The partial answer stands as a row, then the new message is answered.
    let requests = model.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let second = &requests[1].messages;
    assert_eq!(second.len(), 3, "{second:?}");
    assert_eq!(second[1].content, "Let me check");
    assert_eq!(second[1].role, hook_engine::Role::Assistant);
    assert_eq!(second[2].content, "actually do the other thing");
    assert_eq!(second[2].role, hook_engine::Role::User);
    assert_eq!(outcome.messages.last().unwrap().content, "Done with the new thing.");
    // The interrupted round was checkpointed so the words stay on screen.
    let rounds: Vec<usize> = events
        .0
        .lock()
        .unwrap()
        .iter()
        .filter_map(|event| match event {
            EngineEvent::Round { messages, fresh: false } => Some(messages.len()),
            _ => None,
        })
        .collect();
    assert_eq!(rounds.first(), Some(&1));
}

/// A runtime that is stuck waiting forever, and steers the turn while it is.
struct SteeringRuntime {
    steer: SteerHandle,
    /// Cancel the turn and wake its inbox, the way a Stop does.
    stop: Option<Cancellation>,
}

#[async_trait]
impl CodeRuntime for SteeringRuntime {
    async fn run(&self, _request: RunRequest, _host: Arc<dyn Host>) -> Execution {
        self.steer.push(Message::user("stop, do this instead"));
        if let Some(stop) = &self.stop {
            stop.cancel();
            self.steer.wake();
        }
        futures_util::future::pending::<Execution>().await
    }
}

/// A host that can take a running script off the turn, and records what it got.
struct BackgroundHost {
    context: HostContext,
    taken: Mutex<Vec<BackgroundSpec>>,
}

impl BackgroundHost {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            context: HostContext {
                machine: "Ben's laptop".into(),
                platform: "windows".into(),
                directory: Some("C:\\Hook".into()),
            },
            taken: Mutex::new(Vec::new()),
        })
    }
}

impl Host for BackgroundHost {
    fn call(&self, _name: &str, _args: &Value) -> Result<Value, HostError> {
        Ok(Value::Null)
    }

    fn context(&self) -> HostContext {
        self.context.clone()
    }

    fn accepts(&self, _machine: &str) -> bool {
        true
    }

    fn supports_background(&self) -> bool {
        true
    }

    fn background(
        &self,
        spec: BackgroundSpec,
        _run: ExecutionFuture,
        _stop: Cancellation,
    ) -> Result<String, HostError> {
        self.taken.lock().unwrap().push(spec);
        Ok(format!("job_{}", self.taken.lock().unwrap().len()))
    }
}

#[test]
fn a_message_that_arrives_while_a_script_runs_moves_it_to_the_background() {
    let steer = Steer::new();
    let model = Arc::new(ScriptedModel::new(vec![
        call("call-1", "while (true) {}"),
        Completion::text("Answered the new message."),
    ]));
    let runtime = Arc::new(SteeringRuntime {
        steer: steer.clone(),
        stop: None,
    });
    let engine = engine(model.clone(), runtime);
    let host = BackgroundHost::new();

    let outcome = futures::executor::block_on(
        engine.run(steered_input(steer), host.clone(), &Events::default()),
    )
    .unwrap();

    assert_eq!(outcome.stop, TurnStop::End);
    let taken = host.taken.lock().unwrap();
    assert_eq!(taken.len(), 1);
    assert_eq!(taken[0].title, "Checking the thing");
    assert_eq!(taken[0].machine, "Ben's laptop");
    assert_eq!(taken[0].code, "while (true) {}");

    // The tool result says where the script went, and the next request carries
    // both that and the message the person typed.
    let requests = model.requests();
    assert_eq!(requests.len(), 2);
    let second = &requests[1].messages;
    let tool = second
        .iter()
        .find(|message| message.role == hook_engine::Role::Tool)
        .expect("a tool result");
    assert!(tool.content.contains("job_1"), "{}", tool.content);
    assert!(tool.content.contains("background"), "{}", tool.content);
    assert!(second.iter().any(|message| message.content == "stop, do this instead"));
    assert_eq!(outcome.messages.last().unwrap().content, "Answered the new message.");
}

#[test]
fn stop_while_a_script_runs_moves_it_to_the_background_and_ends_the_turn() {
    let steer = Steer::new();
    let cancel = Cancellation::new();
    let model = Arc::new(ScriptedModel::new(vec![call("call-1", "while (true) {}")]));
    let runtime = Arc::new(SteeringRuntime {
        steer: steer.clone(),
        stop: Some(cancel.clone()),
    });
    let engine = engine(model, runtime);
    let host = BackgroundHost::new();

    let mut input = steered_input(steer);
    input.cancel = cancel;
    let outcome = futures::executor::block_on(engine.run(input, host.clone(), &Events::default())).unwrap();

    assert_eq!(outcome.stop, TurnStop::Cancelled);
    assert_eq!(host.taken.lock().unwrap().len(), 1);
    let tool = outcome
        .messages
        .iter()
        .find(|message| message.role == hook_engine::Role::Tool)
        .expect("a tool result");
    assert!(tool.content.contains("job_1"), "{}", tool.content);
}

#[test]
fn a_background_call_returns_a_job_id_without_running_here() {
    let model = Arc::new(ScriptedModel::new(vec![
        Completion::call(
            "",
            "call-1",
            json!({
                "machine": "Ben's laptop",
                "title": "Checking the thing",
                "code": "return 1",
                "timeout": 30,
                "background": true
            }),
        ),
        Completion::text("Carrying on."),
    ]));
    let runtime = Arc::new(MockRuntime::new(Vec::new()));
    let engine = engine(model, runtime.clone());
    let host = BackgroundHost::new();
    let steer = Steer::new();

    let outcome =
        futures::executor::block_on(engine.run(steered_input(steer), host.clone(), &NoopSink)).unwrap();

    assert_eq!(outcome.stop, TurnStop::End);
    assert!(runtime.requests().is_empty(), "the script did not run on this thread");
    let taken = host.taken.lock().unwrap();
    assert_eq!(taken.len(), 1);
    let result = outcome.messages[1].tool_result.as_ref().expect("a tool result");
    assert!(!result.is_error);
    assert!(result.content.contains("job_1"), "{}", result.content);
    assert!(result.content.contains("background"), "{}", result.content);
}

#[test]
fn a_host_without_background_keeps_the_old_cancel_rule_even_when_steered() {
    // A host that cannot run a script in the background (the browser tab) must
    // not detach: the turn's own cancel still reaches the script, and the
    // engine waits for it to come back.
    let steer = Steer::new();
    let cancel = Cancellation::new();
    let model = Arc::new(ScriptedModel::new(vec![call("call-1", "while (true) {}")]));
    let runtime = Arc::new(CancellingRuntime { cancel: cancel.clone() });
    let engine = engine(model, runtime);
    let mut input = steered_input(steer);
    input.cancel = cancel;
    let outcome = futures::executor::block_on(engine.run(input, host(), &NoopSink)).unwrap();
    assert_eq!(outcome.stop, TurnStop::Cancelled);
    assert!(outcome.messages[1].tool_result.as_ref().unwrap().is_error);
}
