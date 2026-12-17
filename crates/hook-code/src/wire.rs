//! The protocol between the sandbox and whatever runs the script.
//!
//! The native runtime evaluates in-process, so it needs none of this. A runtime
//! that lives in another thread — a browser Worker — speaks these messages, and
//! the messages are deliberately the *only* thing that crosses: the code, the
//! API paths, the limits, one host call at a time, and the outcome.
//!
//! Nothing here knows what a function means. A host call travels as a name and
//! a JSON value to the side that holds the policy, and comes back as the same
//! `{ ok, value | error }` envelope the native sandbox builds, so a script's
//! `try`/`catch` behaves identically wherever it runs.
//!
//! One execution owns one channel. A Worker is created for an execution and
//! terminated when it ends, which is how "nothing survives between executions
//! except what the host persisted" stays true without a reset step.
//!
//! **Two spellings, deliberately.** `ScriptErrorKind` carries no
//! `rename_all`, so it crosses as `"Timeout"`, `"Syntax"`, `"Cancelled"` — and
//! `Execution` is already deserialized from a remote host in
//! `engine_turn.rs`, so that spelling is a wire format between Hook builds, not
//! a style choice. `HostErrorKind` is snake_case (`"denied"`) and is what a
//! script reads as `error.name`. Do not tidy either one into the other: the
//! first would break a conversation with a machine running an older Hook.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::types::{Execution, HostError, ScriptError};


/// Where the script runs, in the terms the engine already resolved.
///
/// Memory and stack ceilings are absent on purpose: they are a property of an
/// interpreter that can be told about them. A Worker gets the browser's heap and
/// the only lever left is terminating it, which is what a deadline does.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WireLimits {
    pub timeout_ms: u64,
    pub max_output_bytes: usize,
    pub max_output_lines: usize,
    pub max_host_calls: usize,
}

/// Everything one execution needs to start.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WireStart {
    /// The **wrapped** source: the prologue, the API bindings and the user's
    /// code, assembled by [`crate::wrapper::wrap`].
    ///
    /// The Worker does not build any of it. That is what keeps adding a function
    /// to the API a Rust-only change: the paths come from `api::functions()`, the
    /// bindings are generated in Rust, and the far side only strips the types and
    /// runs what it was given.
    pub source: String,
    /// Bytes before the user's first line, so a diagnostic on line 1 is reported
    /// at the column the model wrote instead of the column of the prologue.
    pub prefix_len: usize,
    pub limits: WireLimits,
}

/// What the host sends the script's side.
///
/// Only the wasm driver sends these — it is the only runtime whose sandbox is
/// on the other side of a channel — but it is declared here with the rest of the
/// protocol so both halves of the contract are one file.
#[allow(dead_code)]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ToScript {
    /// Start an execution. Always first.
    Run(WireStart),
    /// The answer to one [`FromScript::Call`].
    Return { response: Value },
}

/// What the script's side sends back.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FromScript {
    /// The script called an API function and is waiting on the answer.
    Call { name: String, args: Value },
    /// The script finished, threw, or was stopped. Always the last message.
    Done { execution: WireExecution },
}

/// What the host answers one call with.
///
/// This is the `{ ok, value | error }` envelope both sandboxes return from
/// `__hook_call`, and it lives here rather than in either runtime so the
/// injected bindings can be one piece of JavaScript shared by both. A script
/// sees the same object either way, so `e.hook.kind` and `e.code` mean the same
/// thing in a Worker as in QuickJS.
#[derive(Clone, Debug)]
pub enum HostResponse {
    Ok { value: Value },
    Err { error: HostError },
}

impl HostResponse {
    pub fn value(&self) -> Value {
        match self {
            Self::Ok { value } => serde_json::json!({ "ok": true, "value": value }),
            Self::Err { error } => serde_json::json!({ "ok": false, "error": error }),
        }
    }

    pub fn encode(&self) -> String {
        // A failure to encode the answer must not take the sandbox down; the
        // script sees a failed call it can catch, exactly as in `quickjs.rs`.
        serde_json::to_string(&self.value()).unwrap_or_else(|_| {
            "{\"ok\":false,\"error\":{\"kind\":\"failed\",\"message\":\"could not encode the host result\"}}"
                .into()
        })
    }
}

/// The parts of an [`Execution`] the script's side can know.
///
/// The rest — the machine, the directory, the pictures a call opened, the
/// timings — belong to the host, and the host fills them in after the script
/// stops. Keeping them out means the sandbox never has to be told where it is.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WireExecution {
    pub value: Option<Value>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub error: Option<ScriptError>,
}

impl WireExecution {
    /// Assemble the record the engine stores, leaving the host's fields empty
    /// for the caller to fill from the host it used.
    pub fn into_execution(self) -> Execution {
        Execution {
            value: self.value,
            stdout: self.stdout,
            stderr: self.stderr,
            error: self.error,
            calls: Vec::new(),
            truncated: self.truncated,
            duration: std::time::Duration::ZERO,
            context: None,
            images: Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_run_message_is_one_object_with_the_start_flattened_into_it() {
        let message = ToScript::Run(WireStart {
            source: "(async()=>{return 1;}})()".into(),
            prefix_len: 11,
            limits: WireLimits {
                timeout_ms: 1_000,
                max_output_bytes: 64 * 1024,
                max_output_lines: 2_000,
                max_host_calls: 100,
            },
        });
        let encoded: Value = serde_json::from_str(&serde_json::to_string(&message).unwrap())
            .expect("a run message");
        assert_eq!(encoded["kind"], "run");
        assert_eq!(encoded["source"], "(async()=>{return 1;}})()");
        assert_eq!(encoded["prefix_len"], 11);
        assert_eq!(encoded["limits"]["timeout_ms"], 1_000);
    }

    #[test]
    fn a_call_round_trips_as_the_rust_side_wrote_it() {
        let message: FromScript =
            serde_json::from_str(r#"{"kind":"call","name":"fs.read","args":{"path":"a"}}"#)
                .expect("a call");
        match message {
            FromScript::Call { name, args } => {
                assert_eq!(name, "fs.read");
                assert_eq!(args, serde_json::json!({ "path": "a" }));
            }
            other => panic!("expected a call, got {other:?}"),
        }
    }

    #[test]
    fn a_finished_execution_carries_the_error_shape_the_engine_stores() {
        let message = r#"{"kind":"done","execution":{"value":null,"stdout":"","stderr":"",
            "truncated":false,"error":{"kind":"Timeout","message":"execution exceeded 1 second",
            "line":null,"column":null,"last_call":null,"stack":null}}}"#;
        let parsed: FromScript = serde_json::from_str(message).expect("a finished execution");
        let FromScript::Done { execution } = parsed else {
            panic!("expected a done message");
        };
        let error = execution.error.expect("the error survives the wire");
        assert_eq!(error.kind, crate::ScriptErrorKind::Timeout);
        assert_eq!(error.kind.label(), "Timed out");
        // PascalCase: `Execution` is a wire format between Hook builds (see the
        // module comment). A change here is a compatibility break.
        let raw = serde_json::to_value(&error).expect("the error encodes");
        assert_eq!(raw["kind"], "Timeout");
    }

    #[test]
    fn the_host_envelope_is_the_one_the_bindings_read() {
        let ok = HostResponse::Ok {
            value: serde_json::json!(42),
        };
        assert_eq!(ok.encode(), r#"{"ok":true,"value":42}"#);

        let err = HostResponse::Err {
            error: HostError::denied("this machine has no filesystem").at("fs.read"),
        };
        let encoded: Value = serde_json::from_str(&err.encode()).expect("an envelope");
        assert_eq!(encoded["ok"], false);
        assert_eq!(encoded["error"]["kind"], "denied");
        // The bindings read this as `error.lastCall`; it has to stay a string.
        assert_eq!(encoded["error"]["call"], "fs.read");
    }
}
