//! The one tool the model is given.
//!
//! Its schema is the same on every host and in every product. The functions it
//! can reach are described once, in the system message; this is only the door.

use std::time::Duration;

use serde_json::{json, Value};

use crate::model::ToolSchema;

pub const EXECUTE_CODE: &str = "execute_code";

#[derive(Clone, Debug)]
pub struct ExecuteCode {
    pub machine: String,
    pub code: String,
    pub timeout: Duration,
    pub max_output_bytes: Option<usize>,
    pub max_output_lines: Option<usize>,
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
`timeout` is required, in seconds, at least 1. Pick the smallest timeout that comfortably covers \
the work; there is no maximum. A call without it is refused.\n\n\
Output is capped at 64 KB and 2,000 lines by default. Raise `max_output_bytes` or \
`max_output_lines` for a call that needs more.\n\n\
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
                }
            },
            "required": ["machine", "code", "timeout"],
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

        Ok(Self {
            machine,
            code,
            timeout,
            max_output_bytes,
            max_output_lines,
        })
    }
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
    fn a_complete_call_parses() {
        let call = parse(json!({
            "machine": "Ben's laptop",
            "code": "return 1",
            "timeout": 30
        }))
        .unwrap();
        assert_eq!(call.machine, "Ben's laptop");
        assert_eq!(call.timeout, Duration::from_secs(30));
        assert_eq!(call.max_output_bytes, None);
    }

    #[test]
    fn a_missing_timeout_names_the_rule() {
        let error = parse(json!({ "machine": "m", "code": "return 1" })).unwrap_err();
        assert!(error.message.contains("timeout"), "{error}");
        assert!(error.message.contains("required"), "{error}");
    }

    #[test]
    fn a_zero_or_negative_timeout_is_refused() {
        for timeout in [0, -1] {
            let error = parse(json!({ "machine": "m", "code": "x", "timeout": timeout })).unwrap_err();
            assert!(error.message.contains("at least 1"), "{error}");
        }
    }

    #[test]
    fn a_missing_machine_is_refused_without_an_implicit_target() {
        let error = parse(json!({ "code": "x", "timeout": 1 })).unwrap_err();
        assert!(error.message.contains("machines.list"), "{error}");
        assert!(error.message.contains("here"), "{error}");
    }

    #[test]
    fn output_overrides_must_be_positive_integers() {
        let error = parse(json!({
            "machine": "m", "code": "x", "timeout": 1, "max_output_bytes": 0
        }))
        .unwrap_err();
        assert!(error.message.contains("at least 1"), "{error}");

        let error = parse(json!({
            "machine": "m", "code": "x", "timeout": 1, "max_output_lines": 1.5
        }))
        .unwrap_err();
        assert!(error.message.contains("positive integer"), "{error}");
    }

    #[test]
    fn the_schema_requires_machine_code_and_timeout() {
        let schema = schema();
        let required = schema.parameters["required"].as_array().unwrap();
        for name in ["machine", "code", "timeout"] {
            assert!(required.iter().any(|value| value == name), "{name}");
        }
    }
}
