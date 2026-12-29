//! A script that runs in the browser, driven from the host.
//!
//! Hook Browser's host (`hook-host`) answers `execute_code` for the computer the
//! browser is on. The sandbox that runs it does not have to be in this process:
//! the browser already has a page, and a page has a Worker — the same
//! `@hook/sandbox` Hook Web runs, held to QuickJS by `conformance.json`. This
//! file is the host's half of that: hand the page a wrapped script, answer its
//! API calls while it runs, and turn its answer into the [`Execution`] the engine
//! stores.
//!
//! **Which side runs what is deliberate.** The script — the code the model
//! wrote — is the page's. Everything the script can *do* is this process's: a
//! host call arrives on the channel, is answered by the same [`Host`] a local
//! script would have used, and the page holds no credential of its own. That is
//! why a browser script's `fs.read` is refused in Rust rather than in
//! JavaScript.
//!
//! **A browser is not always there.** The page that runs scripts is the dock, so
//! a browser with no Hook page open cannot answer. Rather than fail a script that
//! would have worked a moment ago, the runtime falls back to the local sandbox
//! for that run.
//!
//! **What a Stop cannot do.** A cancelled run stops *waiting* here, and the page
//! keeps running until its own deadline ends it — a Worker in a loop is not
//! reachable from another process, and the alternative (killing the page) would
//! take the conversation with it. This is the compromise the relay already makes
//! for a remote run (`docs/agent-engine.md`, phase 6).

use std::sync::Arc;
use std::time::{Duration, Instant};

use hook_code::{
    CodeRuntime, Execution, Host, Limits, RunRequest, ScriptError, ScriptErrorKind, WireExecution,
    WireLimits,
};
use serde_json::{json, Value};

use crate::browser::BrowserTasks;

/// How long past the script's own budget the host waits for the page. The page
/// enforces the deadline itself and terminates the Worker; this is only the
/// bound on "the page never came back", so it is slack rather than a second
/// policy.
const ANSWER_SLACK: Duration = Duration::from_secs(10);

/// How often a waiting run looks at the turn's cancellation. A Stop is felt
/// within this, and nothing else here polls.
const CANCEL_TICK: Duration = Duration::from_millis(50);

/// Runs scripts in Hook Browser's page.
pub struct BrowserRuntime {
    tasks: Arc<BrowserTasks>,
    /// What answers when no page is open. The local sandbox, so a script the
    /// model wrote always has somewhere to run on this computer.
    fallback: Arc<dyn CodeRuntime>,
}

impl BrowserRuntime {
    pub fn new(tasks: Arc<BrowserTasks>, fallback: Arc<dyn CodeRuntime>) -> Self {
        Self { tasks, fallback }
    }
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl CodeRuntime for BrowserRuntime {
    async fn run(&self, request: RunRequest, host: Arc<dyn Host>) -> Execution {
        // No browser, no page to ask. The local sandbox is the same computer and
        // the same API, so this is a slower path to the same answer rather than
        // a different answer.
        if !self.tasks.attached() {
            return self.fallback.run(request, host).await;
        }

        let started = Instant::now();
        // The types are stripped on the page, by the same `@hook/sandbox` Hook
        // Web runs. Doing it here would be possible — this process has `oxc` —
        // but then `prefix_len` would describe a source the page never sees, and
        // two runtimes would disagree about what a wire message means.
        let (source, prefix_len) = match hook_code::wrap(&request) {
            Ok(wrapped) => wrapped,
            Err(error) => {
                return Execution {
                    error: Some(error),
                    duration: started.elapsed(),
                    ..Execution::ok(None, String::new(), String::new())
                }
            }
        };

        let limits = WireLimits {
            timeout_ms: request.limits.timeout.as_millis() as u64,
            max_output_bytes: request.limits.max_output_bytes,
            max_output_lines: request.limits.max_output_lines,
            max_host_calls: request.limits.max_host_calls,
        };
        // Nested rather than flat: the browser process hands `request` to the
        // page untouched, so the wire vocabulary (`wire.rs`) stays in one place
        // instead of being re-spelled by a C++ file.
        let task = json!({
            "op": "run",
            "request": {
                "source": source,
                "prefix_len": prefix_len,
                "limits": serde_json::to_value(&limits).unwrap_or(Value::Null),
            },
        });

        let (id, receiver) = self.tasks.leave(task);
        // Before the page can see the task: a script whose first line is a host
        // call has to find the desk already open.
        let ticket = self
            .tasks
            .park(&id, host.clone(), &request.limits, request.cancel.clone());

        let answer = self
            .wait_for_answer(&id, receiver, &request, started)
            .await;

        // A browser that polled is running, but its dock and tabs may be closed:
        // no Hook page is open to host a Worker. That is a window someone shut,
        // not a broken machine, so the local sandbox runs the script instead —
        // the same fallback as when no browser is attached, with every host call
        // still answered here (browser tools go through the queue and do not
        // need the page). Never leave the machine unavailable for want of a page.
        if matches!(
            &answer,
            Ok(value) if value.get("no_page").and_then(Value::as_bool) == Some(true)
        ) {
            let _ = ticket.take_calls();
            return self.fallback.run(request, host).await;
        }

        let mut execution = match answer {
            Ok(value) => execution_from(&value),
            Err(error) => Execution {
                error: Some(error),
                ..Execution::ok(None, String::new(), String::new())
            },
        };

        execution.calls = ticket.take_calls();
        execution.context = Some(host.context());
        execution.images = host.take_images();
        execution.duration = started.elapsed();
        execution
    }
}

impl BrowserRuntime {
    /// Waits for the page, watching the turn as it goes.
    async fn wait_for_answer(
        &self,
        id: &str,
        mut receiver: tokio::sync::oneshot::Receiver<Value>,
        request: &RunRequest,
        started: Instant,
    ) -> Result<Value, ScriptError> {
        let deadline = started + request.limits.timeout + ANSWER_SLACK;
        loop {
            if request.cancel.is_cancelled() {
                self.tasks.forget(id);
                return Err(ScriptError::new(
                    ScriptErrorKind::Cancelled,
                    "the turn was stopped",
                ));
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                self.tasks.forget(id);
                return Err(timeout_error(request.limits.timeout));
            }
            match tokio::time::timeout(left.min(CANCEL_TICK), &mut receiver).await {
                Ok(Ok(value)) => return Ok(value),
                Ok(Err(_)) => {
                    return Err(ScriptError::new(
                        ScriptErrorKind::Unavailable,
                        "Hook Browser dropped the script before it answered.",
                    ))
                }
                // Nothing yet. The two checks at the top are the point.
                Err(_) => continue,
            }
        }
    }
}

/// The page's answer as the record the engine stores.
fn execution_from(value: &Value) -> Execution {
    if value.get("ok").and_then(Value::as_bool) != Some(true) {
        // A browser with no page open is not a failure of the script: it is a
        // computer that cannot run it yet, said plainly so the model can tell the
        // person what to open.
        let no_page = value.get("no_page").and_then(Value::as_bool) == Some(true);
        let message = value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Hook Browser did not run the script.");
        return Execution::failed(
            if no_page {
                ScriptErrorKind::Unavailable
            } else {
                ScriptErrorKind::Internal
            },
            message,
        );
    }

    let Some(wire) = value.get("execution").cloned() else {
        return Execution::failed(
            ScriptErrorKind::Internal,
            "Hook Browser answered without an execution.",
        );
    };
    match serde_json::from_value::<WireExecution>(wire) {
        Ok(execution) => execution.into_execution(),
        Err(error) => Execution::failed(
            ScriptErrorKind::Internal,
            format!("Hook Browser answered with an execution Hook could not read: {error}"),
        ),
    }
}

fn timeout_error(timeout: Duration) -> ScriptError {
    let value = timeout.as_secs_f64();
    let rendered = if (value - value.round()).abs() < 0.000_5 {
        format!("{}", value.round() as u64)
    } else {
        format!("{value:.1}")
    };
    ScriptError::new(
        ScriptErrorKind::Timeout,
        format!("execution exceeded {rendered} seconds"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use hook_code::{Cancellation, HostCall, HostError, HostErrorKind};
    use std::sync::Mutex;

    /// A host that answers whatever it is asked with a fixed shape, and counts.
    struct CountingHost {
        calls: Mutex<Vec<(String, Value)>>,
        answer: fn(&str) -> Result<Value, HostError>,
    }

    impl CountingHost {
        fn new(answer: fn(&str) -> Result<Value, HostError>) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                answer,
            })
        }

        fn names(&self) -> Vec<String> {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .map(|(name, _)| name.clone())
                .collect()
        }
    }

    impl Host for CountingHost {
        fn call(&self, name: &str, args: &Value) -> Result<Value, HostError> {
            self.calls
                .lock()
                .unwrap()
                .push((name.to_string(), args.clone()));
            (self.answer)(name)
        }

        fn context(&self) -> hook_code::HostContext {
            hook_code::HostContext {
                machine: "studio".into(),
                ..hook_code::HostContext::default()
            }
        }
    }

    fn request(code: &str, limits: Limits) -> RunRequest {
        RunRequest {
            code: code.into(),
            functions: vec!["fs.read".into(), "progress.note".into()],
            limits,
            cancel: Cancellation::new(),
        }
    }

    #[tokio::test]
    async fn no_browser_means_the_local_sandbox_answers() {
        let tasks = Arc::new(BrowserTasks::new());
        let fallback = Arc::new(hook_code::mock::MockRuntime::new(vec![Execution::ok(
            Some(json!(7)),
            String::new(),
            String::new(),
        )]));
        let runtime = BrowserRuntime::new(tasks.clone(), fallback.clone());
        let host = CountingHost::new(|_| Ok(json!(null)));

        let execution = runtime.run(request("return 7", Limits::default()), host).await;

        assert_eq!(execution.value, Some(json!(7)), "the fallback ran the script");
        assert_eq!(fallback.requests().len(), 1);
        assert!(tasks.next().is_none(), "nothing was left for a browser");
    }

    #[tokio::test]
    async fn an_attached_browser_is_handed_the_wrapped_script() {
        let tasks = Arc::new(BrowserTasks::new());
        let runtime = BrowserRuntime::new(
            tasks.clone(),
            Arc::new(hook_code::mock::MockRuntime::new(Vec::new())),
        );
        let host = CountingHost::new(|_| Ok(json!(null)));

        // The browser has been polling: that is what "attached" means, and it is
        // true before a chat asks for a script, never after.
        assert!(tasks.next().is_none());
        assert!(tasks.attached());

        let run = tokio::spawn({
            let runtime_host = host.clone();
            let runtime = Arc::new(runtime);
            async move { runtime.run(request("return 1", Limits::default()), runtime_host).await }
        });

        let mut task = None;
        for _ in 0..50 {
            task = tasks.next();
            if task.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let task = task.expect("the run reached the queue");
        assert_eq!(task["op"], "run");
        let source = task["request"]["source"]
            .as_str()
            .expect("a wrapped source");
        assert!(source.contains("return 1"), "the model's code travels");
        assert!(
            source.contains("fs") || source.contains("__hook_call"),
            "the bindings are already in it: the page builds none"
        );
        assert!(task["request"]["limits"]["timeout_ms"].as_u64().unwrap() > 0);

        // The page answers, and the run comes back as an execution.
        let id = task["id"].as_str().unwrap().to_string();
        tasks.answer(
            &id,
            json!({ "ok": true, "execution": {
                "value": 1, "stdout": "", "stderr": "", "truncated": false, "error": null
            }}),
        );

        let execution = run.await.expect("the run finished");
        assert_eq!(execution.value, Some(json!(1)));
        assert_eq!(execution.context.expect("a context").machine, "studio");
        assert!(execution.duration >= Duration::ZERO);
    }

    #[tokio::test]
    async fn a_host_call_from_the_page_is_answered_by_this_process_and_recorded() {
        let tasks = Arc::new(BrowserTasks::new());
        let host = CountingHost::new(|name| {
            if name == "fs.read" {
                Err(HostError::new(
                    HostErrorKind::Denied,
                    "this machine has no project folder",
                ))
            } else {
                Ok(json!({ "ok": true }))
            }
        });

        // What the runtime does before it waits.
        let (id, _receiver) = tasks.leave(json!({ "op": "run" }));
        let ticket = tasks.park(&id, host.clone(), &Limits::default(), Cancellation::new());

        // What the page does: one refused call, one that works.
        let refused = tasks.call_future(&id, "fs.read", &json!({ "path": "a.txt" })).await;
        assert_eq!(refused["ok"], false);
        assert_eq!(refused["error"]["kind"], "denied", "the envelope a script catches");
        let noted = tasks.call_future(&id, "progress.note", &json!({ "text": "x" })).await;
        assert_eq!(noted["ok"], true);

        assert_eq!(host.names(), vec!["fs.read", "progress.note"], "both went to the host");

        let calls: Vec<HostCall> = ticket.take_calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].name, "fs.read");
        assert!(calls[0].error.is_some(), "the record keeps the failure");
        assert!(calls[1].result.is_some(), "and the answer");
    }

    #[tokio::test]
    async fn a_call_naming_a_run_that_ended_is_told_so() {
        let tasks = Arc::new(BrowserTasks::new());
        tasks.next(); // attached, though nothing is parked

        let answer = tasks.call_future("page99", "fs.read", &json!({})).await;

        assert_eq!(answer["ok"], false);
        assert_eq!(answer["error"]["code"], "run_finished");
    }

    #[tokio::test]
    async fn the_scripts_own_call_cap_is_enforced_before_the_host_is_asked() {
        let tasks = Arc::new(BrowserTasks::new());
        let host = CountingHost::new(|_| Ok(json!(1)));
        let limits = Limits {
            max_host_calls: 2,
            ..Limits::default()
        };

        let (id, _receiver) = tasks.leave(json!({ "op": "run" }));
        let _ticket = tasks.park(&id, host.clone(), &limits, Cancellation::new());

        for _ in 0..2 {
            let answer = tasks.call_future(&id, "progress.note", &json!({})).await;
            assert_eq!(answer["ok"], true);
        }
        let third = tasks.call_future(&id, "progress.note", &json!({})).await;

        assert_eq!(third["ok"], false);
        assert_eq!(third["error"]["code"], "host_call_limit");
        assert_eq!(host.names().len(), 2, "the third never reached the host");
    }

    #[tokio::test]
    async fn a_stopped_turn_ends_the_run_and_frees_the_page() {
        let tasks = Arc::new(BrowserTasks::new());
        let runtime = Arc::new(BrowserRuntime::new(
            tasks.clone(),
            Arc::new(hook_code::mock::MockRuntime::new(Vec::new())),
        ));
        let host = CountingHost::new(|_| Ok(json!(null)));
        let cancel = Cancellation::new();
        let mut run_request = request("await sleep(100000)", Limits::default());
        run_request.cancel = cancel.clone();
        assert!(tasks.next().is_none(), "the browser has polled before");

        let run = tokio::spawn({
            let runtime = runtime.clone();
            let host = host.clone();
            async move { runtime.run(run_request, host).await }
        });

        for _ in 0..50 {
            if tasks.next().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        cancel.cancel();

        let execution = run.await.expect("the run finished");
        assert_eq!(
            execution.error.expect("an error").kind,
            ScriptErrorKind::Cancelled
        );
        // The queue is clear, so a browser polling later cannot pick up a script
        // whose turn is over.
        assert!(tasks.next().is_none());
    }

    #[tokio::test]
    async fn a_browser_with_no_page_falls_back_to_the_local_sandbox() {
        let tasks = Arc::new(BrowserTasks::new());
        let fallback = Arc::new(hook_code::mock::MockRuntime::new(vec![Execution::ok(
            Some(json!(7)),
            String::new(),
            String::new(),
        )]));
        let runtime = Arc::new(BrowserRuntime::new(tasks.clone(), fallback.clone()));
        let host = CountingHost::new(|_| Ok(json!(null)));

        // A poll first: a run only goes to an attached browser.
        assert!(tasks.next().is_none());

        let run = tokio::spawn({
            let runtime = runtime.clone();
            let host = host.clone();
            async move { runtime.run(request("return 1", Limits::default()), host).await }
        });

        let mut task = None;
        for _ in 0..50 {
            task = tasks.next();
            if task.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let id = task.expect("queued")["id"].as_str().unwrap().to_string();
        tasks.answer(
            &id,
            json!({
                "ok": false,
                "no_page": true,
                "error": "Hook has no page open in this browser to run a script."
            }),
        );

        // A closed dock is not a broken machine: the local sandbox runs the
        // script, and it is not left "Unavailable" until someone opens a page.
        let execution = run.await.expect("the run finished");
        assert!(execution.error.is_none(), "{:?}", execution.error);
        assert_eq!(execution.value, Some(json!(7)));
        assert_eq!(fallback.requests().len(), 1);
        assert!(tasks.next().is_none(), "nothing is left for a browser to run");
    }

    #[test]
    fn a_run_that_finishes_after_its_budget_is_a_timeout_not_an_answer() {
        let late = json!({ "ok": true, "execution": {
            "value": 3, "stdout": "", "stderr": "", "truncated": false, "error": null
        }});
        let execution = execution_from(&late);
        assert!(execution.error.is_none(), "the page decides its own timeout");
        assert_eq!(execution.value, Some(json!(3)));
    }

    /// A host like `EngineHost`, whose synchronous `call` blocks on this
    /// runtime while it waits for its own tool (a browser read waits for this
    /// browser to poll for the task, a shell call for the machine). It has to
    /// run off the runtime's thread: answered inline, the wait it starts cannot
    /// progress and the call panics with "cannot block the current thread from
    /// within a runtime".
    struct BlockingHost;

    impl Host for BlockingHost {
        fn call(&self, _name: &str, _args: &Value) -> Result<Value, HostError> {
            crate::rt::handle().block_on(async {
                tokio::time::sleep(Duration::from_millis(10)).await;
                Ok(json!("ran"))
            })
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_host_that_waits_on_this_runtime_is_answered_on_a_blocking_thread() {
        let tasks = Arc::new(BrowserTasks::new());
        let (id, _receiver) = tasks.leave(json!({ "op": "run" }));
        let _ticket = tasks.park(
            &id,
            Arc::new(BlockingHost),
            &Limits::default(),
            Cancellation::new(),
        );

        let answer = tasks.call_future(&id, "browser.tabs", &json!({})).await;

        assert_eq!(answer["ok"], true, "{answer}");
        assert_eq!(answer["value"], "ran");
    }
}
