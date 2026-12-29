#![cfg(not(target_arch = "wasm32"))]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use hook_code::{
    Cancellation, CodeRuntime, Execution, Host, HostError, Limits, QuickJsRuntime, RunRequest,
    ScriptErrorKind,
};
use serde_json::{json, Value};

struct TestHost {
    responses: HashMap<String, Result<Value, HostError>>,
    calls: Mutex<Vec<(String, Value)>>,
    rows: usize,
}

impl TestHost {
    fn new() -> Self {
        Self {
            responses: HashMap::new(),
            calls: Mutex::new(Vec::new()),
            rows: 10_000,
        }
    }

    fn respond(mut self, name: &str, value: Value) -> Self {
        self.responses.insert(name.to_string(), Ok(value));
        self
    }

    fn fail(mut self, name: &str, error: HostError) -> Self {
        self.responses.insert(name.to_string(), Err(error));
        self
    }

    fn calls(&self) -> Vec<(String, Value)> {
        self.calls.lock().unwrap().clone()
    }
}

impl Host for TestHost {
    fn call(&self, name: &str, args: &Value) -> Result<Value, HostError> {
        self.calls
            .lock()
            .unwrap()
            .push((name.to_string(), args.clone()));
        if name == "fs.rows" {
            let rows: Vec<Value> = (0..self.rows)
                .map(|n| json!({ "n": n, "name": format!("row-{n}") }))
                .collect();
            return Ok(json!({ "rows": rows }));
        }
        self.responses
            .get(name)
            .cloned()
            .unwrap_or_else(|| Ok(Value::Null))
    }
}

fn limits(timeout: Duration) -> Limits {
    Limits {
        timeout,
        max_output_bytes: 64 * 1024,
        max_output_lines: 2_000,
        memory_bytes: 64 * 1024 * 1024,
        stack_bytes: 1024 * 1024,
        max_host_calls: 100,
    }
}

fn run_with(code: &str, limits: Limits, functions: &[&str], host: Arc<dyn Host>) -> Execution {
    let request = RunRequest {
        code: code.to_string(),
        functions: functions.iter().map(|name| name.to_string()).collect(),
        limits,
        cancel: Cancellation::new(),
    };
    futures::executor::block_on(QuickJsRuntime.run(request, host))
}

fn run(code: &str, host: Arc<dyn Host>) -> Execution {
    run_with(
        code,
        limits(Duration::from_secs(10)),
        &["fs.read", "fs.rows"],
        host,
    )
}

#[test]
fn awaits_two_calls_filters_and_logs_five_rows() {
    let host = Arc::new(TestHost::new());
    let execution = run(
        r#"
        const { rows } = await fs.rows({});
        const even = rows
          .filter((row: { n: number }) => row.n % 2 === 0)
          .slice(0, 5);
        for (const row of even) console.log(row.name);
        return { count: even.length, first: even[0].name };
        "#,
        host.clone(),
    );

    assert!(execution.error.is_none(), "{:?}", execution.error);
    assert_eq!(
        execution.value,
        Some(json!({ "count": 5, "first": "row-0" }))
    );
    assert_eq!(
        execution.stdout,
        "row-0\nrow-2\nrow-4\nrow-6\nrow-8\n"
    );
    assert_eq!(host.calls().len(), 1);
    assert_eq!(host.calls()[0].0, "fs.rows");
}

#[test]
fn awaits_two_host_calls_in_order() {
    let host = Arc::new(
        TestHost::new()
            .respond("fs.read", json!({ "n": 20 }))
            .respond("fs.other", json!({ "n": 22 })),
    );
    let execution = run_with(
        r#"
        const a = await fs.read({ path: "a" });
        const b = await fs.other({ path: "b" });
        return a.n + b.n;
        "#,
        limits(Duration::from_secs(10)),
        &["fs.read", "fs.other"],
        host.clone(),
    );

    assert!(execution.error.is_none(), "{:?}", execution.error);
    assert_eq!(execution.value, Some(json!(42)));
    let calls = host.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "fs.read");
    assert_eq!(calls[1].0, "fs.other");
}

#[test]
fn a_runaway_script_stops_at_its_timeout() {
    let started = Instant::now();
    let execution = run_with(
        "while (true) {}",
        limits(Duration::from_millis(150)),
        &[],
        Arc::new(TestHost::new()),
    );
    let error = execution.error.expect("a timeout");
    assert_eq!(error.kind, ScriptErrorKind::Timeout, "{error:?}");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "took {:?}",
        started.elapsed()
    );
}

#[test]
fn a_cancelled_script_stops_within_a_second() {
    let cancel = Cancellation::new();
    let handle = cancel.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(50));
        handle.cancel();
    });

    let started = Instant::now();
    let request = RunRequest {
        code: "while (true) {}".into(),
        functions: Vec::new(),
        limits: limits(Duration::from_secs(30)),
        cancel,
    };
    let execution = futures::executor::block_on(
        QuickJsRuntime.run(request, Arc::new(TestHost::new())),
    );
    let error = execution.error.expect("a cancellation");
    assert_eq!(error.kind, ScriptErrorKind::Cancelled, "{error:?}");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "took {:?}",
        started.elapsed()
    );
}

#[test]
fn a_sleep_cut_short_by_stop_throws_and_the_script_stops_there() {
    let cancel = Cancellation::new();
    let handle = cancel.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(50));
        handle.cancel();
    });

    let started = Instant::now();
    let request = RunRequest {
        code: "console.log('before');\nawait sleep(60000);\nconsole.log('after');".into(),
        functions: Vec::new(),
        limits: limits(Duration::from_secs(30)),
        cancel,
    };
    let execution = futures::executor::block_on(
        QuickJsRuntime.run(request, Arc::new(TestHost::new())),
    );
    let error = execution.error.expect("a cancellation");
    assert_eq!(error.kind, ScriptErrorKind::Cancelled, "{error:?}");
    // The sleep threw, so the line after it never ran: a stopped script stops
    // where it was, instead of racing through the rest of its loop.
    assert_eq!(execution.stdout, "before\n");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "took {:?}",
        started.elapsed()
    );
}

#[test]
fn a_script_that_catches_the_stop_still_ends_as_cancelled() {
    let cancel = Cancellation::new();
    let handle = cancel.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(50));
        handle.cancel();
    });

    let request = RunRequest {
        code: "try { await sleep(60000); } catch (e) { console.log('caught ' + e.name); return 'caught'; }\nreturn 'done';".into(),
        functions: Vec::new(),
        limits: limits(Duration::from_secs(30)),
        cancel,
    };
    let execution = futures::executor::block_on(
        QuickJsRuntime.run(request, Arc::new(TestHost::new())),
    );
    let error = execution.error.expect("a cancellation");
    assert_eq!(error.kind, ScriptErrorKind::Cancelled, "{error:?}");
    assert_eq!(execution.value, None, "a stopped run has no answer");
    assert!(execution.stdout.contains("caught cancelled"), "{}", execution.stdout);
}

#[test]
fn a_syntax_error_points_at_the_line() {
    let execution = run("const a = 1;\nconst b: = 2;", Arc::new(TestHost::new()));
    let error = execution.error.expect("a syntax error");
    assert_eq!(error.kind, ScriptErrorKind::Syntax);
    assert_eq!(error.line, Some(2), "{error:?}");
    assert!(error.message.contains('b'), "{error:?}");
}

#[test]
fn a_runtime_error_carries_the_stack() {
    let execution = run(
        "const answer = 1;\nthrow new Error('boom');",
        Arc::new(TestHost::new()),
    );
    let error = execution.error.expect("a runtime error");
    assert_eq!(error.kind, ScriptErrorKind::Runtime);
    assert!(error.message.contains("boom"), "{error:?}");
    assert_eq!(error.line, Some(2), "{error:?}");
    assert!(error.stack.is_some());
}

#[test]
fn a_denied_host_call_is_a_host_error_the_model_can_read() {
    let host = Arc::new(TestHost::new().fail(
        "fs.read",
        HostError::denied("this machine has no filesystem").at("fs.read"),
    ));
    let execution = run(
        "await fs.read({ path: 'x' });",
        host,
    );
    let error = execution.error.expect("a host error");
    assert_eq!(error.kind, ScriptErrorKind::Host, "{error:?}");
    assert!(error.message.contains("no filesystem"), "{error:?}");
    assert_eq!(error.last_call.as_deref(), Some("fs.read"));
}

#[test]
fn output_is_capped_while_the_script_runs() {
    let mut limits = limits(Duration::from_secs(10));
    limits.max_output_bytes = 200;
    limits.max_output_lines = 5;

    let execution = run_with(
        "for (let i = 0; i < 100; i += 1) console.log('x'.repeat(100));",
        limits,
        &[],
        Arc::new(TestHost::new()),
    );

    assert!(execution.error.is_none(), "{:?}", execution.error);
    assert!(execution.truncated);
    assert!(execution.stdout.len() <= 200, "{}", execution.stdout.len());
    assert!(execution.stdout.lines().count() <= 5);
}

#[test]
fn there_is_no_ambient_authority() {
    let execution = run(
        "return [typeof fetch, typeof require, typeof process, typeof globalThis.__hook_call, typeof window];",
        Arc::new(TestHost::new()),
    );
    assert!(execution.error.is_none(), "{:?}", execution.error);
    assert_eq!(
        execution.value,
        Some(json!(["undefined", "undefined", "undefined", "undefined", "undefined"]))
    );
}

#[test]
fn sleep_checks_the_deadline() {
    let started = Instant::now();
    let execution = run_with(
        "await sleep(60000); return 1;",
        limits(Duration::from_millis(100)),
        &[],
        Arc::new(TestHost::new()),
    );
    let error = execution.error.expect("a timeout");
    assert_eq!(error.kind, ScriptErrorKind::Timeout);
    assert!(started.elapsed() < Duration::from_secs(2));
}

struct DeadlineHost {
    answer: Result<Value, HostError>,
}

impl Host for DeadlineHost {
    fn call(&self, _name: &str, _args: &Value) -> Result<Value, HostError> {
        // Stay in flight past the script's deadline, then answer the way the
        // host does when the deadline ended the call (a question waiting for
        // an answer).
        thread::sleep(Duration::from_millis(220));
        self.answer.clone()
    }
}

fn run_cut_off(answer: Result<Value, HostError>) -> Execution {
    let request = RunRequest {
        code: "const a = await ask({ questions: [] }); return a;".into(),
        functions: vec!["ask".into()],
        limits: limits(Duration::from_millis(80)),
        cancel: Cancellation::new(),
    };
    futures::executor::block_on(
        QuickJsRuntime.run(request, Arc::new(DeadlineHost { answer })),
    )
}

#[test]
fn a_host_call_that_timed_out_at_the_deadline_keeps_its_own_sentence() {
    let execution = run_cut_off(Err(HostError::failed(
        "execution exceeded its time limit while a question was waiting for the person to answer. The question was taken off their screen and was not answered - no answer reached you.",
    )
    .with_code("timeout")
    .at("ask")));
    let error = execution.error.expect("a timeout");
    assert_eq!(error.kind, ScriptErrorKind::Timeout, "{error:?}");
    assert!(error.message.contains("not answered"), "{error:?}");
}

#[test]
fn a_host_call_that_finishes_after_the_deadline_is_a_plain_timeout() {
    let execution = run_cut_off(Ok(json!({ "answered": true })));
    let error = execution.error.expect("a timeout");
    assert_eq!(error.kind, ScriptErrorKind::Timeout, "{error:?}");
    assert!(error.message.contains("execution exceeded"), "{error:?}");
}

#[test]
fn an_undefined_return_is_not_a_value() {
    let execution = run("console.log('done');", Arc::new(TestHost::new()));
    assert!(execution.error.is_none());
    assert_eq!(execution.value, None);
    assert_eq!(execution.stdout, "done\n");
}

#[test]
fn the_host_call_cap_is_enforced() {
    let mut limits = limits(Duration::from_secs(10));
    limits.max_host_calls = 2;
    let host = Arc::new(TestHost::new().respond("fs.read", json!(null)));
    let execution = run_with(
        "await fs.read({}); await fs.read({}); await fs.read({});",
        limits,
        &["fs.read"],
        host,
    );
    let error = execution.error.expect("a host error");
    assert_eq!(error.kind, ScriptErrorKind::Host, "{error:?}");
    assert!(error.message.contains("host-call limit"), "{error:?}");
}

#[test]
fn a_script_can_catch_a_host_error_and_adapt() {
    let host = Arc::new(TestHost::new().fail(
        "fs.read",
        HostError::denied("not a file").at("fs.read"),
    ));
    let execution = run(
        r#"
        try {
          await fs.read({ path: "x" });
        } catch (error) {
          return "recovered: " + error.message;
        }
        "#,
        host,
    );
    assert!(execution.error.is_none(), "{:?}", execution.error);
    assert_eq!(
        execution.value,
        Some(json!("recovered: not a file"))
    );
    assert_eq!(execution.calls.len(), 1);
    assert!(execution.calls[0].error.is_some());
}
