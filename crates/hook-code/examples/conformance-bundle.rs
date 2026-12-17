//! Fills or checks the wrapped source of every conformance case.
//!
//! The wrapper lives in Rust only (`wrapper.rs`), so the table's `source` is
//! produced here and consumed by `packages/sandbox/src/sandbox.test.ts`. That
//! gives the browser test byte-identical input without a Rust toolchain, and it
//! makes a change to the wrapper a failing assertion rather than a slow drift:
//! `crates/hook-code/tests/conformance.rs` fails until the table is regenerated.
//!
//!   cargo run -p hook-code --example conformance-bundle -- --write
//!   cargo run -p hook-code --example conformance-bundle          # print the bundle
//!
//! Both take the table's path as an optional last argument.

use std::process::ExitCode;

use hook_code::{wrap, Cancellation, Limits, RunRequest};
use serde_json::{json, Value};

const DEFAULT_TABLE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/conformance.json");

fn main() -> ExitCode {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let write = arguments.iter().any(|argument| argument == "--write");
    let path = arguments
        .iter()
        .find(|argument| !argument.starts_with("--"))
        .cloned()
        .unwrap_or_else(|| DEFAULT_TABLE.to_string());

    let Ok(text) = std::fs::read_to_string(&path) else {
        eprintln!("could not read {path}");
        return ExitCode::FAILURE;
    };
    let Ok(mut suite) = serde_json::from_str::<Value>(&text) else {
        eprintln!("{path} is not valid JSON");
        return ExitCode::FAILURE;
    };

    let defaults = suite["defaults"]["limits"].clone();
    let Some(cases) = suite["cases"].as_array_mut() else {
        eprintln!("{path} has no cases");
        return ExitCode::FAILURE;
    };

    let mut bundle = Vec::with_capacity(cases.len());
    for case in cases.iter_mut() {
        let name = case["name"].as_str().unwrap_or("<unnamed>").to_string();
        let code = case["code"].as_str().unwrap_or_default().to_string();
        let functions: Vec<String> = case["functions"]
            .as_array()
            .map(|values| {
                values
                    .iter()
                    .filter_map(|value| value.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();

        let request = RunRequest {
            code,
            functions,
            limits: Limits::default(),
            cancel: Cancellation::new(),
        };
        let (source, prefix_len) = match wrap(&request) {
            Ok(wrapped) => wrapped,
            Err(error) => {
                eprintln!("{name}: {error}");
                return ExitCode::FAILURE;
            }
        };

        case["source"] = Value::String(source.clone());
        case["prefix_len"] = json!(prefix_len);

        bundle.push(json!({
            "name": name,
            "source": source,
            "prefix_len": prefix_len,
            "limits": case.get("limits").cloned().unwrap_or_else(|| defaults.clone()),
            "ok": case.get("ok").cloned().unwrap_or(Value::Null),
            "deny": case.get("deny").cloned().unwrap_or(Value::Null),
            "expect": case["expect"].clone(),
        }));
    }

    if write {
        let count = cases.len();
        let Ok(pretty) = serde_json::to_string_pretty(&suite) else {
            eprintln!("could not encode {path}");
            return ExitCode::FAILURE;
        };
        if let Err(error) = std::fs::write(&path, format!("{pretty}\n")) {
            eprintln!("could not write {path}: {error}");
            return ExitCode::FAILURE;
        }
        eprintln!("wrote {count} cases into {path}");
        return ExitCode::SUCCESS;
    }

    match serde_json::to_string(&json!({ "cases": bundle })) {
        Ok(text) => {
            println!("{text}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("could not encode the bundle: {error}");
            ExitCode::FAILURE
        }
    }
}
