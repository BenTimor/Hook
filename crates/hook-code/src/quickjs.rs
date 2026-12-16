//! The QuickJS sandbox.
//!
//! One runtime, one context, one execution. The script never sees a filesystem,
//! a network or a process: it sees the injected API, `console`, `sleep` and the
//! JavaScript built-ins. Every API function funnels through one Rust call.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::panic::AssertUnwindSafe;
use std::rc::Rc;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use futures_channel::oneshot;
use rquickjs::{CaughtError, Context, Ctx, Function, Object, Promise, Runtime, Value as JsValue};
use serde_json::{json, Value};

use crate::output::Output;
use crate::transform;
use crate::types::{
    clip, Cancellation, CodeRuntime, Execution, Host, HostCall, HostError, HostErrorKind, RunRequest,
    ScriptError, ScriptErrorKind,
};

/// How much of one host value is kept in the execution record. The record is for
/// maintainers; a file read does not need to be stored twice.
const RECORD_VALUE_BYTES: usize = 8 * 1024;

#[derive(Clone, Debug, Default)]
pub struct QuickJsRuntime;

#[async_trait::async_trait]
impl CodeRuntime for QuickJsRuntime {
    async fn run(&self, request: RunRequest, host: Arc<dyn Host>) -> Execution {
        let (tx, rx) = oneshot::channel();
        let spawned = thread::Builder::new()
            .name("hook-code".into())
            .spawn(move || {
                let execution =
                    std::panic::catch_unwind(AssertUnwindSafe(|| execute(request, host)))
                        .unwrap_or_else(|_| {
                            Execution::internal("the sandbox panicked; the turn can continue")
                        });
                let _ = tx.send(execution);
            });

        if let Err(error) = spawned {
            return Execution::internal(format!("could not start the sandbox: {error}"));
        }

        match rx.await {
            Ok(execution) => execution,
            Err(_) => Execution::internal("the sandbox stopped without an answer"),
        }
    }
}

fn execute(request: RunRequest, host: Arc<dyn Host>) -> Execution {
    let started = Instant::now();
    let deadline = started
        .checked_add(request.limits.timeout)
        .unwrap_or_else(Instant::now);

    if request.cancel.is_cancelled() {
        return cancelled(started.elapsed());
    }

    // The wrapper puts everything before the user's first line, so the first
    // line stays line 1 and the column shift is the only adjustment needed.
    let (source, prefix_len) = match wrap(&request) {
        Ok(wrapped) => wrapped,
        Err(error) => {
            return Execution {
                error: Some(error),
                duration: started.elapsed(),
                ..Execution::ok(None, String::new(), String::new())
            }
        }
    };

    let transform = match transform::strip_types(&source, prefix_len) {
        Ok(transform) => transform,
        Err(mut error) => {
            error.stack = None;
            return Execution {
                error: Some(error),
                duration: started.elapsed(),
                ..Execution::ok(None, String::new(), String::new())
            };
        }
    };

    let runtime = match Runtime::new() {
        Ok(runtime) => runtime,
        Err(error) => {
            return Execution::internal(format!("could not create the JavaScript runtime: {error}"))
        }
    };
    runtime.set_memory_limit(request.limits.memory_bytes.max(1024 * 1024));
    runtime.set_max_stack_size(request.limits.stack_bytes.max(64 * 1024));

    let interrupt_cancel = request.cancel.clone();
    runtime.set_interrupt_handler(Some(Box::new(move || {
        interrupt_cancel.is_cancelled() || Instant::now() >= deadline
    })));

    let context = match Context::full(&runtime) {
        Ok(context) => context,
        Err(error) => {
            return Execution::internal(format!("could not create the JavaScript context: {error}"))
        }
    };

    host.set_deadline(deadline);

    let captured = context.with(|ctx| {
        run_in_context(&ctx, &transform, &request, host.clone(), deadline, started)
    });

    let mut execution = Execution {
        value: captured.value,
        stdout: captured.stdout,
        stderr: captured.stderr,
        error: captured.error,
        calls: captured.calls,
        truncated: captured.truncated,
        duration: started.elapsed(),
        context: Some(host.context()),
        images: host.take_images(),
    };

    if execution.error.is_none() {
        // The interrupt handler is also the deadline: a script that ends just
        // as the deadline passes must not be reported as a success.
        if request.cancel.is_cancelled() {
            execution.error = Some(cancelled_error(request.limits.timeout));
        } else if Instant::now() >= deadline {
            execution.error = Some(timeout_error(request.limits.timeout));
        }
    }

    execution
}

struct Captured {
    value: Option<Value>,
    error: Option<ScriptError>,
    stdout: String,
    stderr: String,
    truncated: bool,
    calls: Vec<HostCall>,
}

impl Captured {
    fn failed(error: ScriptError) -> Self {
        Self {
            value: None,
            error: Some(error),
            stdout: String::new(),
            stderr: String::new(),
            truncated: false,
            calls: Vec::new(),
        }
    }
}

fn run_in_context(
    ctx: &Ctx<'_>,
    transform: &transform::Transform,
    request: &RunRequest,
    host: Arc<dyn Host>,
    deadline: Instant,
    started: Instant,
) -> Captured {
    let stdout = Rc::new(RefCell::new(Output::new(
        request.limits.max_output_bytes,
        request.limits.max_output_lines,
    )));
    let stderr = Rc::new(RefCell::new(Output::new(
        request.limits.max_output_bytes,
        request.limits.max_output_lines,
    )));
    let calls = Rc::new(RefCell::new(Vec::<HostCall>::new()));
    let call_count = Rc::new(Cell::new(0usize));
    let last_call = Rc::new(RefCell::new(Option::<String>::None));

    let setup = || -> rquickjs::Result<()> {
        let globals = ctx.globals();

        // Console capture.
        let out = stdout.clone();
        let err = stderr.clone();
        let write = Function::new(ctx.clone(), move |stream: String, line: String| {
            if stream == "stderr" {
                err.borrow_mut().line(&line);
            } else {
                out.borrow_mut().line(&line);
            }
        })?;
        globals.set("__hook_out", write)?;

        // Sleep. It checks the deadline itself, because the interpreter's
        // interrupt handler cannot fire while a native function is running.
        let sleep_cancel = request.cancel.clone();
        let sleep = Function::new(ctx.clone(), move |millis: f64| {
            let millis = if millis.is_finite() && millis > 0.0 {
                millis.min(60.0 * 60.0 * 1000.0)
            } else {
                0.0
            };
            let until = Instant::now() + Duration::from_secs_f64(millis / 1000.0);
            loop {
                if sleep_cancel.is_cancelled() || Instant::now() >= deadline {
                    return;
                }
                let now = Instant::now();
                if now >= until {
                    return;
                }
                thread::sleep((until - now).min(Duration::from_millis(25)));
            }
        })?;
        globals.set("__hook_sleep", sleep)?;

        // The one host boundary.
        let host = host.clone();
        let recorded = calls.clone();
        let count = call_count.clone();
        let last = last_call.clone();
        let cancel = request.cancel.clone();
        let max_calls = request.limits.max_host_calls;
        let raw = Function::new(
            ctx.clone(),
            move |name: String, args_json: String| -> String {
                if cancel.is_cancelled() {
                    return envelope(HostError::cancelled().at(name));
                }
                if Instant::now() >= deadline {
                    return envelope(
                        HostError::new(HostErrorKind::Failed, "the execution deadline passed")
                            .with_code("timeout")
                            .at(name),
                    );
                }

                let used = count.get() + 1;
                count.set(used);
                if used > max_calls {
                    return envelope(
                        HostError::new(
                            HostErrorKind::Failed,
                            format!("this execution reached its host-call limit of {max_calls}"),
                        )
                        .with_code("host_call_limit")
                        .at(name),
                    );
                }

                *last.borrow_mut() = Some(name.clone());
                let args: Value = serde_json::from_str(&args_json).unwrap_or(Value::Null);
                let call_started = Instant::now();
                let outcome =
                    std::panic::catch_unwind(AssertUnwindSafe(|| host.call(&name, &args)));
                let duration = call_started.elapsed();

                let mut record = HostCall {
                    name: name.clone(),
                    args: clip(&args, RECORD_VALUE_BYTES),
                    result: None,
                    error: None,
                    started_ms: started.elapsed().as_millis() as u64,
                    duration_ms: duration.as_millis() as u64,
                };

                let response = match outcome {
                    Ok(Ok(value)) => {
                        record.result = Some(clip(&value, RECORD_VALUE_BYTES));
                        json!({ "ok": true, "value": value })
                    }
                    Ok(Err(error)) => {
                        record.error = Some(error.clone());
                        json!({ "ok": false, "error": error })
                    }
                    Err(_) => {
                        let error = HostError::failed("the host call panicked").at(name.clone());
                        record.error = Some(error.clone());
                        json!({ "ok": false, "error": error })
                    }
                };
                recorded.borrow_mut().push(record);

                if cancel.is_cancelled() {
                    return envelope(HostError::cancelled().at(name));
                }
                if Instant::now() >= deadline {
                    return envelope(
                        HostError::new(HostErrorKind::Failed, "the execution deadline passed")
                            .with_code("timeout")
                            .at(name),
                    );
                }

                serde_json::to_string(&response).unwrap_or_else(|_| {
                    "{\"ok\":false,\"error\":{\"kind\":\"failed\",\"message\":\"could not encode the host result\"}}".into()
                })
            },
        )?;
        globals.set("__hook_call", raw)?;

        Ok(())
    };

    if let Err(error) = setup() {
        return Captured::failed(ScriptError::new(
            ScriptErrorKind::Internal,
            format!("could not install the sandbox API: {error}"),
        ));
    }

    let evaluated: rquickjs::Result<Promise> = ctx.eval(transform.code.clone());
    let promise = match evaluated {
        Ok(promise) => promise,
        Err(error) => {
            return finish_with_error(
                ctx,
                error,
                &request.cancel,
                deadline,
                request.limits.timeout,
                transform,
                &last_call,
                &stdout,
                &stderr,
                &calls,
            )
        }
    };

    match promise.finish::<JsValue>() {
        Ok(value) => {
            let value = js_to_json(ctx, value);
            let (stdout_text, stdout_truncated) = stdout.borrow().snapshot();
            let (stderr_text, stderr_truncated) = stderr.borrow().snapshot();
            Captured {
                value,
                error: None,
                stdout: stdout_text,
                stderr: stderr_text,
                truncated: stdout_truncated || stderr_truncated,
                calls: calls.borrow().clone(),
            }
        }
        Err(error) => finish_with_error(
            ctx,
            error,
            &request.cancel,
            deadline,
            request.limits.timeout,
            transform,
            &last_call,
            &stdout,
            &stderr,
            &calls,
        ),
    }
}

#[allow(clippy::too_many_arguments)]
fn finish_with_error(
    ctx: &Ctx<'_>,
    error: rquickjs::Error,
    cancel: &Cancellation,
    deadline: Instant,
    timeout: Duration,
    transform: &transform::Transform,
    last_call: &Rc<RefCell<Option<String>>>,
    stdout: &Rc<RefCell<Output>>,
    stderr: &Rc<RefCell<Output>>,
    calls: &Rc<RefCell<Vec<HostCall>>>,
) -> Captured {
    let shaped = if cancel.is_cancelled() {
        cancelled_error(timeout)
    } else if Instant::now() >= deadline {
        timeout_error(timeout)
    } else {
        shape_exception(ctx, error, transform, &last_call.borrow())
    };

    let (stdout_text, stdout_truncated) = stdout.borrow().snapshot();
    let (stderr_text, stderr_truncated) = stderr.borrow().snapshot();

    Captured {
        value: None,
        error: Some(shaped),
        stdout: stdout_text,
        stderr: stderr_text,
        truncated: stdout_truncated || stderr_truncated,
        calls: calls.borrow().clone(),
    }
}

fn shape_exception(
    ctx: &Ctx<'_>,
    error: rquickjs::Error,
    transform: &transform::Transform,
    tracked_last: &Option<String>,
) -> ScriptError {
    match CaughtError::from_error(ctx, error) {
        CaughtError::Exception(exception) => {
            let message = exception
                .message()
                .unwrap_or_else(|| "the script threw an exception".into());
            let stack = exception.stack();

            let object = exception.as_object();
            let hook: Option<Object> = object.get("hook").ok();
            let (kind, message) = match hook {
                Some(hook) => {
                    let detail: Option<String> = hook.get("message").ok().flatten();
                    (ScriptErrorKind::Host, detail.unwrap_or(message))
                }
                None => (ScriptErrorKind::Runtime, message),
            };

            let last_call = object
                .get::<_, Option<String>>("lastCall")
                .ok()
                .flatten()
                .or_else(|| tracked_last.clone());

            let (line, column) = parse_stack(stack.as_deref().unwrap_or(""))
                .and_then(|(line, column)| transform.original_position(line, column))
                .unwrap_or((0, 0));

            let mut shaped = ScriptError::new(kind, message).with_stack(stack);
            if line > 0 {
                shaped.line = Some(line);
                shaped.column = Some(column);
            }
            shaped.last_call = last_call;
            shaped
        }
        CaughtError::Value(value) => {
            ScriptError::new(ScriptErrorKind::Runtime, format!("{value:?}"))
                .with_stack(None)
                .from_call(tracked_last.clone().unwrap_or_default())
        }
        CaughtError::Error(error) => {
            ScriptError::new(ScriptErrorKind::Internal, error.to_string())
        }
    }
}

fn js_to_json<'js>(ctx: &Ctx<'js>, value: JsValue<'js>) -> Option<Value> {
    if value.is_undefined() {
        return None;
    }
    let globals = ctx.globals();
    if globals.set("__hook_value", value.clone()).is_err() {
        return None;
    }
    let text: rquickjs::Result<Option<String>> = ctx.eval("JSON.stringify(__hook_value)");
    let _ = globals.remove("__hook_value");
    match text {
        Ok(Some(text)) => serde_json::from_str(&text).ok(),
        Ok(None) => None,
        Err(_) => {
            let _ = ctx.catch();
            let rendered = value
                .as_string()
                .and_then(|string| string.to_string().ok())
                .unwrap_or_else(|| "[unserializable value]".into());
            Some(Value::String(rendered))
        }
    }
}

fn envelope(error: HostError) -> String {
    serde_json::to_string(&json!({ "ok": false, "error": error }))
        .unwrap_or_else(|_| "{\"ok\":false}".into())
}

fn cancelled_error(timeout: Duration) -> ScriptError {
    let _ = timeout;
    ScriptError::new(ScriptErrorKind::Cancelled, "the turn was stopped")
}

fn timeout_error(timeout: Duration) -> ScriptError {
    ScriptError::new(
        ScriptErrorKind::Timeout,
        format!("execution exceeded {} seconds", seconds(timeout)),
    )
}

fn cancelled(elapsed: Duration) -> Execution {
    Execution {
        error: Some(cancelled_error(Duration::ZERO)),
        duration: elapsed,
        ..Execution::ok(None, String::new(), String::new())
    }
}

fn seconds(duration: Duration) -> String {
    let value = duration.as_secs_f64();
    if (value - value.round()).abs() < 0.000_5 {
        format!("{}", value.round() as u64)
    } else {
        format!("{value:.1}")
    }
}

/// The wrapper, the bindings and the user's code on one line.
///
/// Keeping the user's first line on line 1 is what makes a stack trace point at
/// the line the model wrote. The prefix is long, so line-1 columns are shifted
/// back by the caller.
fn wrap(request: &RunRequest) -> Result<(String, usize), ScriptError> {
    let mut tree = ApiNode::default();
    for path in &request.functions {
        let segments: Vec<&str> = path.split('.').collect();
        if segments.is_empty()
            || segments.len() > 3
            || segments.iter().any(|segment| !is_identifier(segment))
        {
            return Err(ScriptError::new(
                ScriptErrorKind::Internal,
                format!("invalid API path: {path}"),
            ));
        }
        tree.insert(&segments, path);
    }

    let mut source = String::with_capacity(request.code.len() + 8 * 1024);
    source.push_str("(async()=>{");
    source.push_str(
        "const __raw=globalThis.__hook_call;delete globalThis.__hook_call;\
         const __out=globalThis.__hook_out;delete globalThis.__hook_out;\
         const __sleep=globalThis.__hook_sleep;delete globalThis.__hook_sleep;",
    );
    source.push_str(
        "const __fmt=(v)=>{if(typeof v==='string')return v;if(v instanceof Error)return v.stack||String(v);\
         if(typeof v==='undefined')return 'undefined';try{const s=JSON.stringify(v);\
         return s===undefined?String(v):s}catch(e){return String(v)}};\
         const __emit=(stream)=>(...args)=>{__out(stream,args.map(__fmt).join(' '))};\
         const console={log:__emit('stdout'),info:__emit('stdout'),debug:__emit('stdout'),\
         warn:__emit('stderr'),error:__emit('stderr')};",
    );
    source.push_str(
        "const __call=(name,args)=>{let s;try{s=JSON.stringify(args===undefined?{}:args)}\
         catch(e){throw new TypeError('arguments must be JSON-serializable: '+e.message)}\
         const r=JSON.parse(__raw(name,s));if(!r.ok){const e=new Error(r.error.message);\
         e.name=r.error.kind;e.code=r.error.code||'';e.lastCall=r.error.call||name;\
         e.hook=r.error;throw e}return Promise.resolve(r.value)};\
         const sleep=(ms)=>{__sleep(Number(ms)||0);return Promise.resolve()};",
    );
    tree.render(&mut source);
    // The user's code sits in its own block so a `const console` in the script
    // shadows ours instead of colliding with it.
    source.push('{');
    let prefix_len = source.len();
    source.push_str(&request.code);
    source.push_str("\n}})()");
    Ok((source, prefix_len))
}

#[derive(Default)]
struct ApiNode {
    children: BTreeMap<String, ApiNode>,
    leaf: bool,
}

impl ApiNode {
    fn insert(&mut self, segments: &[&str], full: &str) {
        match segments.split_first() {
            Some((head, rest)) if rest.is_empty() => {
                let node = self.children.entry((*head).to_string()).or_default();
                node.leaf = true;
                let _ = full;
            }
            Some((head, rest)) => {
                self.children
                    .entry((*head).to_string())
                    .or_default()
                    .insert(rest, full);
            }
            None => {}
        }
    }

    fn render(&self, out: &mut String) {
        for (name, node) in &self.children {
            if node.leaf && node.children.is_empty() {
                out.push_str(&format!(
                    "const {name}=(a)=>__call({},a);",
                    json_string(name)
                ));
                continue;
            }

            out.push_str(&format!("const {name}={{}};"));
            for (child, child_node) in &node.children {
                render_member(out, name, child, child_node, name);
            }
        }
    }
}

fn render_member(out: &mut String, expr: &str, name: &str, node: &ApiNode, path: &str) {
    let full = format!("{path}.{name}");
    if node.leaf && node.children.is_empty() {
        out.push_str(&format!(
            "{expr}[{}]=(a)=>__call({},a);",
            json_string(name),
            json_string(&full)
        ));
        return;
    }

    out.push_str(&format!("{expr}[{}]={{}};", json_string(name)));
    for (child, child_node) in &node.children {
        render_member(out, &format!("{expr}[{}]", json_string(name)), child, child_node, &full);
    }
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into())
}

fn is_identifier(value: &str) -> bool {
    let mut chars = value.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphabetic() || first == '_' || first == '$' => {}
        _ => return false,
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '$')
}

fn parse_stack(stack: &str) -> Option<(u32, u32)> {
    for line in stack.lines().take(8) {
        let bytes = line.as_bytes();
        let mut index = 0;
        while index < bytes.len() {
            if bytes[index] != b':' {
                index += 1;
                continue;
            }
            let mut line_end = index + 1;
            while line_end < bytes.len() && bytes[line_end].is_ascii_digit() {
                line_end += 1;
            }
            if line_end == index + 1 || line_end >= bytes.len() || bytes[line_end] != b':' {
                index += 1;
                continue;
            }
            let mut column_end = line_end + 1;
            while column_end < bytes.len() && bytes[column_end].is_ascii_digit() {
                column_end += 1;
            }
            if column_end == line_end + 1 {
                index += 1;
                continue;
            }
            let line_number = stack[index + 1..line_end].parse().ok()?;
            let column = stack[line_end + 1..column_end].parse().ok()?;
            return Some((line_number, column));
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_quickjs_stack_frame() {
        let stack = "    at <anonymous> (script.js:3:17)\n    at eval (script.js:1:1)";
        assert_eq!(parse_stack(stack), Some((3, 17)));
    }

    #[test]
    fn ignores_a_url_in_a_message() {
        assert_eq!(parse_stack("Error: see https://example.com/a"), None);
    }

    #[test]
    fn renders_a_nested_api() {
        let mut tree = ApiNode::default();
        tree.insert(&["fs", "read"], "fs.read");
        tree.insert(&["workspace", "tasks", "list"], "workspace.tasks.list");
        tree.insert(&["set_title"], "set_title");
        let mut out = String::new();
        tree.render(&mut out);
        assert!(out.contains("const fs={}"), "{out}");
        assert!(out.contains("fs[\"read\"]"), "{out}");
        assert!(out.contains("workspace[\"tasks\"][\"list\"]"), "{out}");
        assert!(out.contains("const set_title="), "{out}");
    }
}
