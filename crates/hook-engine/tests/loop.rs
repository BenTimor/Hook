use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use hook_code::mock::MockRuntime;
use hook_code::{
    Cancellation, CodeRuntime, Execution, Host, HostContext, HostError, RunRequest,
    ScriptErrorKind,
};
use hook_engine::{
    Completion, Engine, EngineConfig, EngineError, EngineEvent, EventSink, FixedRuntime, Message,
    NoopSink, ScriptedModel, TurnInput, TurnStop, Usage,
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