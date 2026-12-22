//! Scripts this conversation is running in the background.
//!
//! Schemas only: what a function takes and returns. The code that runs one
//! stays in `hook-core` (`jobs.rs`), next to the scripts it keeps alive.

use serde_json::{json, Value};

/// The four functions the agent sees under `jobs.*`.
pub fn definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "jobs_list",
                "description": "List the background jobs of this conversation: the scripts still running in the background and the ones that finished, failed or were stopped recently. Each row has an id, a title, the machine it runs on, a status (running, done, failed or stopped) and its elapsed time. jobs.get reads one with its output.",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "jobs_get",
                "description": "Read one background job of this conversation, by id, with its status and — once it has finished — its output. Use it to inspect a job started with `background: true`, or one that was moved to the background when a new message arrived or Stop was pressed.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The job id, e.g. job_1a2b3c4d, from jobs.list or the note a finished job left." }
                    },
                    "required": ["id"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "jobs_wait",
                "description": "Wait for a background job of this conversation to finish, up to `timeout` seconds (default 120, at most 600). Returns the job with its output the moment it settles, or its current state if the wait runs out. The script is already running; waiting does not start it again, and the result is the one jobs.get shows.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The job id, e.g. job_1a2b3c4d." },
                        "timeout": { "type": "number", "description": "Seconds to wait, at least 1 and at most 600. Default 120." }
                    },
                    "required": ["id"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "jobs_stop",
                "description": "Stop a background job of this conversation: the script is cancelled and the job's status becomes stopped. A job that already finished is left as it is.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The job id, e.g. job_1a2b3c4d." }
                    },
                    "required": ["id"],
                    "additionalProperties": false
                }
            }
        }),
    ]
}
