//! The browser's sandbox: a Worker, driven from here.
//!
//! A Worker is another thread of the page, so the script cannot block the
//! window — which is the property the native runtime gets from running on a
//! thread of its own. Everything the script *does* still has to reach Rust: a
//! host call is posted here, answered by [`Host::call`], and posted back, so the
//! policy, the argument validation and the dispatch are the ones every other
//! host path uses. The Worker holds no credential and can reach nothing on its
//! own.
//!
//! What this file is not: a second sandbox. TypeScript, the injected API, console
//! capture, the output and host-call caps, the deadline and the error shapes are
//! the other side of `wire.rs`, because they are the same rules whether the
//! interpreter is QuickJS or the browser's. `conformance.json` runs the same
//! scripts through both, so a change to one that the other does not follow is a
//! failing test rather than a quiet divergence.
//!
//! **One Worker per execution**, terminated when it ends. That is how "nothing
//! survives between executions except what the host persisted" is true here
//! without a reset step, and it is also the only way to stop a script that never
//! yields: a `while (true) {}` blocks the Worker's own event loop, so a timer
//! inside it can never fire. The deadline is enforced out here by terminating.

use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_channel::mpsc::{unbounded, UnboundedReceiver};
use futures_util::future::{select, Either};
use futures_util::FutureExt;
use futures_util::StreamExt;
use js_sys::Function;
use wasm_bindgen::prelude::*;
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::JsFuture;
use web_sys::{MessageEvent, Worker};

use crate::types::{
    clip, Cancellation, CodeRuntime, Execution, Host, HostCall, HostError, HostErrorKind, RunRequest,
    ScriptError, ScriptErrorKind,
};
use crate::wire::{FromScript, HostResponse, ToScript, WireExecution, WireLimits, WireStart};
use crate::wrapper::wrap;

/// How much of one host value is kept in the execution record. The record is for
/// maintainers; a file read does not need to be stored twice.
const RECORD_VALUE_BYTES: usize = 8 * 1024;

/// How often a running script is asked whether the turn was stopped. A Stop has
/// to be felt quickly; the native runtime stops inside the interpreter, and this
/// is the closest equivalent without one.
const TICK_MS: f64 = 25.0;

/// Makes a fresh Worker. A runtime replaces it after every execution, so this is
/// a factory rather than a handle: the previous one is terminated, not reused.
type Factory = Arc<dyn Fn() -> Result<Worker, String> + Send + Sync>;

/// Runs scripts in a browser Worker.
pub struct WorkerRuntime {
    factory: Factory,
    executions: AtomicUsize,
}

impl WorkerRuntime {
    /// `factory` must start a Worker whose script is `@hook/sandbox`'s worker
    /// entry. It takes no argument and is called once per execution.
    pub fn new(factory: impl Fn() -> Result<Worker, String> + Send + Sync + 'static) -> Self {
        Self {
            factory: Arc::new(factory),
            executions: AtomicUsize::new(0),
        }
    }

    /// How many scripts this runtime has started. Diagnostics only.
    pub fn executions(&self) -> usize {
        self.executions.load(Ordering::Relaxed)
    }
}

/// The browser's clock. `std::time::Instant` has no implementation on
/// `wasm32-unknown-unknown` — reading it panics — so every duration in this file
/// comes from here instead.
fn now_ms() -> f64 {
    js_sys::Date::now()
}

fn secs(millis: f64) -> Duration {
    Duration::from_secs_f64((millis / 1000.0).max(0.0))
}

/// A wait that the page's event loop can run during.
async fn pause(millis: f64) {
    let promise = js_sys::Promise::new(&mut |resolve, _reject| {
        let global = js_sys::global();
        let Ok(set_timeout) = js_sys::Reflect::get(&global, &JsValue::from_str("setTimeout"))
        else {
            // A host with no timers cannot wait; resolving immediately makes the
            // loop spin, which the deadline still ends.
            let _ = resolve.call0(&JsValue::UNDEFINED);
            return;
        };
        let Ok(set_timeout) = set_timeout.dyn_into::<Function>() else {
            let _ = resolve.call0(&JsValue::UNDEFINED);
            return;
        };
        let _ = set_timeout.call2(
            &JsValue::UNDEFINED,
            &resolve,
            &JsValue::from_f64(millis.max(0.0)),
        );
    });
    let _ = JsFuture::from(promise).await;
}

#[cfg_attr(not(target_arch = "wasm32"), async_trait::async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait::async_trait(?Send))]
impl CodeRuntime for WorkerRuntime {
    async fn run(&self, request: RunRequest, host: Arc<dyn Host>) -> Execution {
        let started = now_ms();
        let deadline = started + request.limits.timeout.as_secs_f64() * 1000.0;

        if request.cancel.is_cancelled() {
            return cancelled_execution(started, started);
        }

        // Assemble the source before anything can hold a callback: a Worker is
        // started with an `onmessage` that borrows a `Closure` owned by this
        // stack frame, and dropping that closure while the Worker still has it is
        // a use-after-free. So every early return happens before the handler is
        // installed, and the handler is cleared before it is dropped.
        let (source, prefix_len) = match wrap(&request) {
            Ok(wrapped) => wrapped,
            Err(error) => {
                return Execution {
                    error: Some(error),
                    duration: secs(now_ms() - started),
                    ..Execution::ok(None, String::new(), String::new())
                }
            }
        };

        let worker = match (self.factory)() {
            Ok(worker) => worker,
            Err(error) => {
                return Execution::failed(
                    ScriptErrorKind::Unavailable,
                    format!("the browser sandbox could not start: {error}"),
                )
            }
        };
        self.executions.fetch_add(1, Ordering::Relaxed);

        let (sender, receiver) = unbounded::<FromScript>();
        let on_message = {
            let sender = sender.clone();
            Closure::<dyn FnMut(MessageEvent)>::new(move |event: MessageEvent| {
                let Some(text) = event.data().as_string() else {
                    return;
                };
                match serde_json::from_str::<FromScript>(&text) {
                    Ok(message) => {
                        let _ = sender.unbounded_send(message);
                    }
                    Err(error) => {
                        // A malformed frame is a Hook bug, but it arrives on the
                        // callback thread, so it is reported as a failed call
                        // rather than panicking inside a page event.
                        let _ = sender.unbounded_send(FromScript::Done {
                            execution: WireExecution {
                                value: None,
                                stdout: String::new(),
                                stderr: String::new(),
                                truncated: false,
                                error: Some(ScriptError::new(
                                    ScriptErrorKind::Internal,
                                    format!("the sandbox sent a message Hook could not read: {error}"),
                                )),
                            },
                        });
                    }
                }
            })
        };
        worker.set_onmessage(Some(on_message.as_ref().unchecked_ref()));

        let start = ToScript::Run(WireStart {
            source,
            prefix_len,
            limits: WireLimits {
                timeout_ms: request.limits.timeout.as_millis() as u64,
                max_output_bytes: request.limits.max_output_bytes,
                max_output_lines: request.limits.max_output_lines,
                max_host_calls: request.limits.max_host_calls,
            },
        });

        let execution = match post(&worker, &start) {
            Err(error) => Execution::internal(error),
            Ok(()) => {
                self.drive(&worker, receiver, &request, host, started, deadline)
                    .await
            }
        };

        // Detach first, then stop: a message already queued can still be
        // delivered to a terminated Worker's handler, and the closure above is
        // about to go out of scope.
        worker.set_onmessage(None);
        stop(&worker);

        execution
    }
}

impl WorkerRuntime {
    /// The message loop. Every await here is either the script asking a question
    /// or a tick, and both are short, so Stop and the deadline are felt within
    /// [`TICK_MS`].
    async fn drive(
        &self,
        worker: &Worker,
        mut receiver: UnboundedReceiver<FromScript>,
        request: &RunRequest,
        host: Arc<dyn Host>,
        started: f64,
        deadline: f64,
    ) -> Execution {
        let mut calls: Vec<HostCall> = Vec::new();

        loop {
            if request.cancel.is_cancelled() {
                return cancelled_execution(started, now_ms());
            }
            if now_ms() >= deadline {
                return stopped_with_timeout(&request.cancel, request.limits.timeout, started);
            }

            let wait = (deadline - now_ms()).clamp(1.0, TICK_MS);
            let next = receiver.next();
            let tick = pause(wait);
            futures_util::pin_mut!(next, tick);

            let message = match select(next, tick).await {
                Either::Left((message, _)) => message,
                // Nothing yet. The checks at the top of the loop are the point.
                Either::Right(_) => continue,
            };

            let Some(message) = message else {
                return Execution::failed(
                    ScriptErrorKind::Internal,
                    "the sandbox stopped without an answer",
                );
            };

            match message {
                FromScript::Call { name, args } => {
                    let response = self
                        .answer(
                            &name,
                            &args,
                            &host,
                            &request.cancel,
                            request.limits.max_host_calls,
                            deadline,
                            started,
                            &mut calls,
                        )
                        .await;
                    if let Err(error) = post(worker, &ToScript::Return { response }) {
                        return Execution::internal(error);
                    }
                }
                FromScript::Done { execution } => {
                    return finish(execution, calls, &host, &request.cancel, deadline, started);
                }
            }
        }
    }

    /// One host call: the caps, the deadline, the panic guard and the record,
    /// exactly as the native runtime applies them.
    #[allow(clippy::too_many_arguments)]
    async fn answer(
        &self,
        name: &str,
        args: &serde_json::Value,
        host: &Arc<dyn Host>,
        cancel: &Cancellation,
        max_calls: usize,
        deadline: f64,
        started: f64,
        calls: &mut Vec<HostCall>,
    ) -> serde_json::Value {
        if cancel.is_cancelled() {
            return HostResponse::Err {
                error: HostError::cancelled().at(name),
            }
            .value();
        }
        if now_ms() >= deadline {
            return HostResponse::Err {
                error: HostError::new(HostErrorKind::Failed, "the execution deadline passed")
                    .with_code("timeout")
                    .at(name),
            }
            .value();
        }
        if calls.len() + 1 > max_calls {
            return HostResponse::Err {
                error: HostError::new(
                    HostErrorKind::Failed,
                    format!("this execution reached its host-call limit of {max_calls}"),
                )
                .with_code("host_call_limit")
                .at(name),
            }
            .value();
        }

        let recorded_at = now_ms();
        // `catch_unwind` around an await needs the future wrapped, and the
        // guard is the same one the native runtime applies: a panic inside a
        // host function is a failed call, never a dead page.
        let outcome = AssertUnwindSafe(host.call_future(name, args))
            .catch_unwind()
            .await;
        let mut record = HostCall {
            name: name.to_string(),
            args: clip(args, RECORD_VALUE_BYTES),
            result: None,
            error: None,
            started_ms: (recorded_at - started).max(0.0) as u64,
            duration_ms: (now_ms() - recorded_at).max(0.0) as u64,
        };

        let response = match outcome {
            Ok(Ok(value)) => {
                record.result = Some(clip(&value, RECORD_VALUE_BYTES));
                HostResponse::Ok { value }
            }
            Ok(Err(error)) => {
                record.error = Some(error.clone());
                HostResponse::Err { error }
            }
            Err(_) => {
                let error = HostError::failed("the host call panicked").at(name);
                record.error = Some(error.clone());
                HostResponse::Err { error }
            }
        };
        calls.push(record);

        if cancel.is_cancelled() {
            return HostResponse::Err {
                error: HostError::cancelled().at(name),
            }
            .value();
        }
        if now_ms() >= deadline {
            return HostResponse::Err {
                error: HostError::new(HostErrorKind::Failed, "the execution deadline passed")
                    .with_code("timeout")
                    .at(name),
            }
            .value();
        }

        response.value()
    }
}

fn post(worker: &Worker, message: &ToScript) -> Result<(), String> {
    let Ok(text) = serde_json::to_string(message) else {
        return Err("could not encode the sandbox message".into());
    };
    worker
        .post_message(&JsValue::from_str(&text))
        .map_err(|error| format!("could not reach the sandbox: {error:?}"))
}

fn stop(worker: &Worker) {
    worker.terminate();
}

fn finish(
    execution: WireExecution,
    calls: Vec<HostCall>,
    host: &Arc<dyn Host>,
    cancel: &Cancellation,
    deadline: f64,
    started: f64,
) -> Execution {
    let mut execution = execution.into_execution();
    execution.calls = calls;
    execution.context = Some(host.context());
    execution.images = host.take_images();
    execution.duration = secs(now_ms() - started);

    // A script that ended just as the deadline passed did not finish in time,
    // and one stopped as it ended is still a stopped turn. Same rule as native.
    if execution.error.is_none() {
        if cancel.is_cancelled() {
            execution.error = Some(ScriptError::new(
                ScriptErrorKind::Cancelled,
                "the turn was stopped",
            ));
        } else if now_ms() >= deadline {
            execution.error = Some(timeout_error(Duration::from_secs_f64(
                (deadline - started) / 1000.0,
            )));
        }
    }

    execution
}

/// A turn that was stopped before the script could start or while it ran.
fn cancelled_execution(started: f64, now: f64) -> Execution {
    Execution {
        error: Some(ScriptError::new(
            ScriptErrorKind::Cancelled,
            "the turn was stopped",
        )),
        duration: secs(now - started),
        ..Execution::ok(None, String::new(), String::new())
    }
}

fn stopped_with_timeout(cancel: &Cancellation, timeout: Duration, started: f64) -> Execution {
    if cancel.is_cancelled() {
        return cancelled_execution(started, now_ms());
    }
    Execution {
        error: Some(timeout_error(timeout)),
        duration: secs(now_ms() - started),
        ..Execution::ok(None, String::new(), String::new())
    }
}

fn timeout_error(timeout: Duration) -> ScriptError {
    ScriptError::new(
        ScriptErrorKind::Timeout,
        format!("execution exceeded {} seconds", seconds(timeout)),
    )
}

/// The same rendering `quickjs.rs` uses, so both report a timeout identically.
fn seconds(duration: Duration) -> String {
    let value = duration.as_secs_f64();
    if (value - value.round()).abs() < 0.000_5 {
        format!("{}", value.round() as u64)
    } else {
        format!("{value:.1}")
    }
}
