//! The one tool the model is given.
//!
//! Its schema is the same on every host and in every product. The functions it
//! can reach are described once, in the system message; this is only the door.

use std::time::Duration;

use serde_json::{json, Value};

use crate::model::ToolSchema;

pub const EXECUTE_CODE: &str = "execute_code";

/// The longest title the window is given. A model that overruns is cut rather
/// than refused: the title is a label, not a fact the script depends on.
const MAX_TITLE_CHARS: usize = 90;

#[derive(Clone, Debug)]
pub struct ExecuteCode {
    pub machine: String,
    /// What this run is called in the conversation. Short, in the person's
    /// language, and written by the model: it is the name of the code box.
    pub title: String,
    pub code: String,
    pub timeout: Duration,
    pub max_output_bytes: Option<usize>,
    pub max_output_lines: Option<usize>,
    /// Run the whole script off this turn: the call returns a job id at once
    /// and the result arrives as a note in the conversation when it finishes.
    pub background: bool,
}

#[derive(Clone, Debug)]
pub struct ToolError {
    pub message: String,
}

impl ToolError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ToolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

pub fn schema() -> ToolSchema {
    ToolSchema {
        name: EXECUTE_CODE.into(),
        description: "Run TypeScript on one machine. The script can call every function in the API; \
the functions are injected as globals and return promises, so `await` them. Use `console.log` for \
progress and `return` for the value you want to see. Nothing survives between executions except \
what the functions persist.\n\n\
`machine` is required: a name from `machines.list()`. There is no implicit \"this computer\"; name \
the machine the work should run on.\n\n\
`title` is required: three to eight words naming this run, in the person's language. It is shown \
above the code box and on the status line instead of `Thinking`, so say what the script does \
(\"Reading the failing test\"), never that it is code.\n\n\
Call `progress.note` inside a script that has several parts to say what it is doing at each one.\n\n\
`timeout` is required, in seconds, at least 1. Pick the smallest timeout that comfortably covers \
the work; there is no maximum. A call without it is refused.\n\n\
Output is capped at 64 KB and 2,000 lines by default. Raise `max_output_bytes` or \
`max_output_lines` for a call that needs more.\n\n\
`background: true` runs the whole script off this turn: the call returns at once with a job id, and \
the result is delivered to you as a note when the script finishes. While it runs it keeps its own \
`timeout`; `jobs.list()`, `jobs.get({ id })`, `jobs.wait({ id })` and `jobs.stop({ id })` inspect, \
wait for and stop it. A script still running when a new message arrives or Stop is pressed is moved \
to the background the same way instead of being lost.\n\n\
A failed call returns an error the script may catch. A failed script returns an error to you, with \
its line and the last host call, so you can fix it."
            .into(),
        parameters: json!({
            "type": "object",
            "properties": {
                "machine": {
                    "type": "string",
                    "description": "The machine to run on, by a name from machines.list()."
                },
                "title": {
                    "type": "string",
                    "description": "A short name for this run, three to eight words, e.g. 'Reading the failing test'. Shown to the person; say what the script does, not that it is code."
                },
                "code": {
                    "type": "string",
                    "description": "TypeScript. Call the API, await it, and return the value to show."
                },
                "timeout": {
                    "type": "number",
                    "description": "Seconds. Required. At least 1; choose the smallest that comfortably covers the work."
                },
                "max_output_bytes": {
                    "type": "integer",
                    "description": "Optional. Raise the output byte cap for this call."
                },
                "max_output_lines": {
                    "type": "integer",
                    "description": "Optional. Raise the output line cap for this call."
                },
                "background": {
                    "type": "boolean",
                    "description": "Optional. Run the whole script off this turn: the call returns a job id at once and the result arrives as a note when it finishes. Use jobs.wait, jobs.get, jobs.list or jobs.stop to work with it."
                }
            },
            "required": ["machine", "title", "code", "timeout"],
            "additionalProperties": false
        }),
    }
}

impl ExecuteCode {
    pub fn parse(arguments: &Value) -> Result<Self, ToolError> {
        let object = arguments
            .as_object()
            .ok_or_else(|| ToolError::new("the arguments must be an object"))?;

        let machine = object
            .get("machine")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|machine| !machine.is_empty())
            .ok_or_else(|| {
                ToolError::new(
                    "`machine` is required: a machine name from machines.list(). There is no implicit \"here\".",
                )
            })?
            .to_string();

        let title = object
            .get("title")
            .and_then(Value::as_str)
            .map(one_line)
            .filter(|title| !title.is_empty())
            .ok_or_else(|| {
                ToolError::new(
                    "`title` is required: three to eight words naming this run, e.g. \"Reading the failing test\".",
                )
            })?;
        let title = clip(title, MAX_TITLE_CHARS);

        let code = object
            .get("code")
            .and_then(Value::as_str)
            .filter(|code| !code.trim().is_empty())
            .ok_or_else(|| ToolError::new("`code` is required and may not be empty"))?
            .to_string();

        let timeout = object
            .get("timeout")
            .and_then(Value::as_f64)
            .ok_or_else(|| {
                ToolError::new(
                    "`timeout` is required, in seconds. Choose the smallest timeout that comfortably covers the work.",
                )
            })?;

        if !timeout.is_finite() || timeout < 1.0 {
            return Err(ToolError::new(
                "`timeout` must be a finite number of seconds, at least 1.",
            ));
        }

        let timeout = Duration::try_from_secs_f64(timeout).map_err(|_| {
            ToolError::new("`timeout` is too large for this machine to represent; use a smaller number.")
        })?;

        let max_output_bytes = optional_positive(object.get("max_output_bytes"), "max_output_bytes")?;
        let max_output_lines = optional_positive(object.get("max_output_lines"), "max_output_lines")?;
        let background = match object.get("background") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(flag)) => *flag,
            Some(_) => return Err(ToolError::new("`background` must be true or false")),
        };

        Ok(Self {
            machine,
            title,
            code,
            timeout,
            max_output_bytes,
            max_output_lines,
            background,
        })
    }
}

/// A title is one line: a newline would become a second row in the card.
fn one_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clip(value: String, max: usize) -> String {
    if value.chars().count() <= max {
        return value;
    }
    let mut clipped: String = value.chars().take(max.saturating_sub(1)).collect();
    clipped.push('…');
    clipped
}

fn optional_positive(value: Option<&Value>, name: &str) -> Result<Option<usize>, ToolError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(value) => {
            let number = value.as_u64().ok_or_else(|| {
                ToolError::new(format!("`{name}` must be a positive integer"))
            })?;
            if number == 0 {
                return Err(ToolError::new(format!("`{name}` must be at least 1")));
            }
            Ok(Some(number.min(usize::MAX as u64) as usize))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(value: Value) -> Result<ExecuteCode, ToolError> {
        ExecuteCode::parse(&value)
    }

    #[test]
    fn the_background_flag_defaults_to_off_and_must_be_a_bool() {
        let call = parse(json!({
            "machine": "m", "title": "t", "code": "x", "timeout": 1
        }))
        .unwrap();
        assert!(!call.background);
        let call = parse(json!({
            "machine": "m", "title": "t", "code": "x", "timeout": 1, "background": true
        }))
        .unwrap();
        assert!(call.background);
        let error = parse(json!({
            "machine": "m", "title": "t", "code": "x", "timeout": 1, "background": "yes"
        }))
        .unwrap_err();
        assert!(error.message.contains("background"), "{error}");
    }

    #[test]
    fn a_complete_call_parses() {
        let call = parse(json!({
            "machine": "Ben's laptop",
            "title": "Checking the build",
            "code": "return 1",
            "timeout": 30
        }))
        .unwrap();
        assert_eq!(call.machine, "Ben's laptop");
        assert_eq!(call.title, "Checking the build");
        assert_eq!(call.timeout, Duration::from_secs(30));
        assert_eq!(call.max_output_bytes, None);
    }

    #[test]
    fn a_missing_timeout_names_the_rule() {
        let error = parse(json!({ "machine": "m", "title": "t", "code": "return 1" })).unwrap_err();
        assert!(error.message.contains("timeout"), "{error}");
        assert!(error.message.contains("required"), "{error}");
    }

    #[test]
    fn a_missing_title_is_refused() {
        for title in [None, Some(""), Some("   \n ")] {
            let mut arguments = json!({ "machine": "m", "code": "x", "timeout": 1 });
            if let Some(title) = title {
                arguments["title"] = json!(title);
            }
            let error = parse(arguments).unwrap_err();
            assert!(error.message.contains("title"), "{error}");
        }
    }

    #[test]
    fn a_title_is_one_line_and_bounded() {
        let call = parse(json!({
            "machine": "m",
            "title": "  Reading\n the   test  ",
            "code": "x",
            "timeout": 1
        }))
        .unwrap();
        assert_eq!(call.title, "Reading the test");

        let long = "a".repeat(MAX_TITLE_CHARS + 20);
        let call = parse(json!({
            "machine": "m",
            "title": long,
            "code": "x",
            "timeout": 1
        }))
        .unwrap();
        assert_eq!(call.title.chars().count(), MAX_TITLE_CHARS);
        assert!(call.title.ends_with('…'));
    }

    #[test]
    fn a_zero_or_negative_timeout_is_refused() {
        for timeout in [0, -1] {
            let error = parse(json!({ "machine": "m", "title": "t", "code": "x", "timeout": timeout })).unwrap_err();
            assert!(error.message.contains("at least 1"), "{error}");
        }
    }

    #[test]
    fn a_missing_machine_is_refused_without_an_implicit_target() {
        let error = parse(json!({ "title": "t", "code": "x", "timeout": 1 })).unwrap_err();
        assert!(error.message.contains("machines.list"), "{error}");
        assert!(error.message.contains("here"), "{error}");
    }

    #[test]
    fn output_overrides_must_be_positive_integers() {
        let error = parse(json!({
            "machine": "m", "title": "t", "code": "x", "timeout": 1, "max_output_bytes": 0
        }))
        .unwrap_err();
        assert!(error.message.contains("at least 1"), "{error}");

        let error = parse(json!({
            "machine": "m", "title": "t", "code": "x", "timeout": 1, "max_output_lines": 1.5
        }))
        .unwrap_err();
        assert!(error.message.contains("positive integer"), "{error}");
    }

    #[test]
    fn the_schema_requires_machine_title_code_and_timeout() {
        let schema = schema();
        let required = schema.parameters["required"].as_array().unwrap();
        for name in ["machine", "title", "code", "timeout"] {
            assert!(required.iter().any(|value| value == name), "{name}");
        }
    }
}
