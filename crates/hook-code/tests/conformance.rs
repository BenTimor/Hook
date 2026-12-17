#![cfg(not(target_arch = "wasm32"))]

//! The shared conformance table, run through QuickJS.
//!
//! `tests/conformance.json` is the single source of truth for what a script
//! produces. This test runs every case through the native sandbox;
//! `packages/sandbox/src/sandbox.test.ts` runs the same cases through the browser
//! one, on source built by the same `wrap`. A rule that changes in one and not the
//! other fails on one side of the table or the other.
//!
//! What is *not* here is the part a runtime owns rather than a sandbox: the
//! deadline, a Stop, the host-call cap and the call record. `tests/sandbox.rs`
//! covers those directly.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hook_code::{
    Cancellation, CodeRuntime, Execution, Host, HostError, Limits, QuickJsRuntime, RunRequest,
};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
struct Suite {
    defaults: Defaults,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Defaults {
    limits: LimitsJson,
}

#[derive(Clone, Copy, Deserialize)]
struct LimitsJson {
    timeout_ms: u64,
    max_output_bytes: usize,
    max_output_lines: usize,
    max_host_calls: usize,
}

impl From<LimitsJson> for Limits {
    fn from(limits: LimitsJson) -> Self {
        Limits {
            timeout: Duration::from_millis(limits.timeout_ms),
            max_output_bytes: limits.max_output_bytes,
            max_output_lines: limits.max_output_lines,
            memory_bytes: 64 * 1024 * 1024,
            stack_bytes: 1024 * 1024,
            max_host_calls: limits.max_host_calls,
        }
    }
}

#[derive(Deserialize)]
struct Case {
    name: String,
    code: String,
    #[serde(default)]
    functions: Vec<String>,
    /// The wrapped source, which the browser runner also executes. Regenerate
    /// with `cargo run -p hook-code --example conformance-bundle -- --write`.
    source: String,
    prefix_len: usize,
    #[serde(default)]
    ok: HashMap<String, Value>,
    #[serde(default)]
    deny: HashMap<String, Deny>,
    #[serde(default)]
    limits: Option<LimitsJson>,
    expect: Expect,
}

#[derive(Deserialize)]
struct Deny {
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Expect {
    #[serde(default)]
    value: Option<Value>,
    #[serde(default)]
    stdout: Option<String>,
    #[serde(default)]
    stderr: Option<String>,
    #[serde(default)]
    truncated: Option<bool>,
    #[serde(default)]
    stdout_bytes_at_most: Option<usize>,
    #[serde(default)]
    stdout_lines_at_most: Option<usize>,
    #[serde(default)]
    calls: Option<Vec<String>>,
    #[serde(default)]
    error_kind: Option<String>,
    #[serde(default)]
    error_line: Option<u32>,
    #[serde(default)]
    error_message_includes: Option<String>,
    #[serde(default)]
    error_last_call: Option<String>,
    #[serde(default)]
    has_stack: Option<bool>,
}

struct CaseHost {
    ok: HashMap<String, Value>,
    deny: HashMap<String, Deny>,
    calls: Mutex<Vec<String>>,
}

impl Host for CaseHost {
    fn call(&self, name: &str, _args: &Value) -> Result<Value, HostError> {
        self.calls.lock().unwrap().push(name.to_string());
        if let Some(deny) = self.deny.get(name) {
            return Err(HostError::denied(&deny.message).at(name));
        }
        Ok(self.ok.get(name).cloned().unwrap_or(Value::Null))
    }
}

fn run(case: &Case, limits: Limits) -> Execution {
    let request = RunRequest {
        code: case.code.clone(),
        functions: case.functions.clone(),
        limits,
        cancel: Cancellation::new(),
    };

    // The table's `source` is what the browser runner executes, so it has to be
    // exactly what the wrapper produces here. A wrapper change fails this until
    // the table is regenerated — which is the point: the two sandboxes must
    // never be fed different scripts.
    let (source, prefix_len) = hook_code::wrap(&request).expect("a wrapper");
    assert_eq!(source, case.source, "[{}] wrapped source is stale", case.name);
    assert_eq!(prefix_len, case.prefix_len, "[{}] prefix length", case.name);

    let host = Arc::new(CaseHost {
        ok: case.ok.clone(),
        deny: case
            .deny
            .iter()
            .map(|(name, deny)| (name.clone(), Deny { message: deny.message.clone() }))
            .collect(),
        calls: Mutex::new(Vec::new()),
    });
    let execution = futures::executor::block_on(QuickJsRuntime.run(request, host.clone()));

    if let Some(expected) = &case.expect.calls {
        let executed = host.calls.lock().unwrap().clone();
        assert_eq!(&executed, expected, "[{}] host calls", case.name);
    }
    execution
}

fn check(case: &Case, defaults: &Defaults) {
    let limits: Limits = case.limits.unwrap_or(defaults.limits).into();
    let execution = run(case, limits);
    let expect = &case.expect;

    if let Some(value) = &expect.value {
        let actual = execution.value.clone().unwrap_or(Value::Null);
        assert_eq!(&actual, value, "[{}] value", case.name);
    }
    if let Some(stdout) = &expect.stdout {
        assert_eq!(&execution.stdout, stdout, "[{}] stdout", case.name);
    }
    if let Some(stderr) = &expect.stderr {
        assert_eq!(&execution.stderr, stderr, "[{}] stderr", case.name);
    }
    if let Some(truncated) = expect.truncated {
        assert_eq!(execution.truncated, truncated, "[{}] truncated", case.name);
    }
    if let Some(most) = expect.stdout_bytes_at_most {
        assert!(execution.stdout.len() <= most, "[{}] stdout {} bytes", case.name, execution.stdout.len());
    }
    if let Some(most) = expect.stdout_lines_at_most {
        assert!(
            execution.stdout.lines().count() <= most,
            "[{}] stdout {} lines",
            case.name,
            execution.stdout.lines().count()
        );
    }
    if let Some(kind) = &expect.error_kind {
        let error = execution
            .error
            .as_ref()
            .unwrap_or_else(|| panic!("[{}] expected a {} error, got a result", case.name, kind));
        // `as_str` is the stable spelling ("syntax_error"); the wire spelling is
        // PascalCase. Comparing the stable one keeps this readable.
        let actual = format!("{}", error.kind.as_str());
        let expected = match kind.as_str() {
            "Syntax" => "syntax_error",
            "Runtime" => "runtime_error",
            "Host" => "host_error",
            "Timeout" => "timeout",
            "Cancelled" => "cancelled",
            "Limit" => "limit",
            "Internal" => "internal_error",
            other => other,
        };
        assert_eq!(actual, expected, "[{}] error kind", case.name);
    }
    if let Some(line) = expect.error_line {
        let error = execution.error.as_ref().expect("an error");
        assert_eq!(error.line, Some(line), "[{}] error line ({error:?})", case.name);
    }
    if let Some(needle) = &expect.error_message_includes {
        let error = execution.error.as_ref().expect("an error");
        assert!(
            error.message.contains(needle),
            "[{}] message {:?} does not contain {needle:?}",
            case.name,
            error.message
        );
    }
    if let Some(call) = &expect.error_last_call {
        let error = execution.error.as_ref().expect("an error");
        assert_eq!(error.last_call.as_deref(), Some(call.as_str()), "[{}] last call", case.name);
    }
    if let Some(has_stack) = expect.has_stack {
        let error = execution.error.as_ref().expect("an error");
        assert_eq!(error.stack.is_some(), has_stack, "[{}] stack", case.name);
    }
    if case.expect.error_kind.is_none() {
        assert!(
            execution.error.is_none(),
            "[{}] unexpected error: {:?}",
            case.name,
            execution.error
        );
    }
}

#[test]
fn every_case_matches_the_native_sandbox() {
    let table = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/conformance.json"))
        .expect("the conformance table");
    let suite: Suite = serde_json::from_str(&table).expect("a readable table");
    assert!(!suite.cases.is_empty(), "the table has no cases");
    for case in &suite.cases {
        check(case, &suite.defaults);
    }
}
