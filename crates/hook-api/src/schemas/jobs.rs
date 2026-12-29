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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "jobs",
                    "type": "array",
                    "note": "Oldest first. Each is a JobView without `output` (use jobs.get for it); `finishedAt` and `error` are omitted when absent.",
                    "items": {
                      "type": "object",
                      "fields": [
                        {
                          "name": "id",
                          "type": "string",
                          "note": "Job id, e.g. job_1a2b3c4d."
                        },
                        {
                          "name": "chatId",
                          "type": "string",
                          "note": "The conversation that owns it."
                        },
                        {
                          "name": "title",
                          "type": "string",
                          "note": "One-line description from the background call."
                        },
                        {
                          "name": "machine",
                          "type": "string",
                          "note": "Machine the script runs on."
                        },
                        {
                          "name": "status",
                          "type": "string",
                          "note": "One of \"running\", \"done\", \"failed\" or \"stopped\"."
                        },
                        {
                          "name": "startedAt",
                          "type": "number",
                          "note": "Start time, ms since the Unix epoch."
                        },
                        {
                          "name": "finishedAt",
                          "type": "number",
                          "optional": true,
                          "note": "Present once finished, ms since the Unix epoch; omitted while running."
                        },
                        {
                          "name": "durationMs",
                          "type": "number",
                          "note": "Elapsed milliseconds (0 while running)."
                        },
                        {
                          "name": "ok",
                          "type": "boolean",
                          "note": "true when the script finished without an error (false while running/failed/stopped)."
                        },
                        {
                          "name": "code",
                          "type": "string",
                          "note": "The script source as it was run."
                        },
                        {
                          "name": "error",
                          "type": "string",
                          "optional": true,
                          "note": "The error message when failed (or \"Stopped.\" when stopped); absent when running or done."
                        }
                      ]
                    }
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "Either \"No background jobs in this conversation yet.\" or a reminder to use jobs.get / jobs.wait."
                  }
                ]
              },
              "errors": [
                "\"`id` is required: the job id, e.g. \"job_1a2b3c4d\". — id missing or blank.",
                "`{id}` is not a job of this conversation. jobs.list() has this conversation's jobs. — the id belongs to another conversation.",
                "There is no job called `{id}` in this conversation. {details} — unknown id; details names the jobs here or says there are none.",
                "Background jobs run in Hook on a computer. Run the script in the foreground here, without `background`. — Hook Web refuses jobs.* with this sentence."
              ],
              "notes": [
                "Jobs belong to the conversation that started the script and live in the process's memory; they are not synced across machines. Each conversation keeps at most 20 jobs (oldest finished ones are dropped).",
                "A script becomes a background job when started with background: true, when a new message arrives while it runs, or when Stop is pressed. When a job finishes, a hidden note with its result is delivered to the conversation automatically."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "One JobView, including output once finished and error when failed/stopped.",
                "fields": [
                  {
                    "name": "id",
                    "type": "string",
                    "note": "Job id, e.g. job_1a2b3c4d."
                  },
                  {
                    "name": "chatId",
                    "type": "string",
                    "note": "The conversation that owns it."
                  },
                  {
                    "name": "title",
                    "type": "string",
                    "note": "One-line description from the background call."
                  },
                  {
                    "name": "machine",
                    "type": "string",
                    "note": "Machine the script runs on."
                  },
                  {
                    "name": "status",
                    "type": "string",
                    "note": "One of \"running\", \"done\", \"failed\" or \"stopped\"."
                  },
                  {
                    "name": "startedAt",
                    "type": "number",
                    "note": "Start time, ms since the Unix epoch."
                  },
                  {
                    "name": "finishedAt",
                    "type": "number",
                    "optional": true,
                    "note": "Present once finished, ms since the Unix epoch; omitted while running."
                  },
                  {
                    "name": "durationMs",
                    "type": "number",
                    "note": "Elapsed milliseconds (0 while running)."
                  },
                  {
                    "name": "ok",
                    "type": "boolean",
                    "note": "true when the script finished without an error (false while running/failed/stopped)."
                  },
                  {
                    "name": "code",
                    "type": "string",
                    "note": "The script source as it was run."
                  },
                  {
                    "name": "output",
                    "type": "string",
                    "optional": true,
                    "note": "The formatted execution output; omitted from jobs.list rows, and absent until the job finishes."
                  },
                  {
                    "name": "error",
                    "type": "string",
                    "optional": true,
                    "note": "The error message when failed (or \"Stopped.\" when stopped); absent when running or done."
                  }
                ]
              },
              "errors": [
                "\"`id` is required: the job id, e.g. \"job_1a2b3c4d\". — id missing or blank.",
                "`{id}` is not a job of this conversation. jobs.list() has this conversation's jobs. — the id belongs to another conversation.",
                "There is no job called `{id}` in this conversation. {details} — unknown id; details names the jobs here or says there are none.",
                "Background jobs run in Hook on a computer. Run the script in the foreground here, without `background`. — Hook Web refuses jobs.* with this sentence."
              ],
              "notes": [
                "Jobs belong to the conversation that started the script and live in the process's memory; they are not synced across machines. Each conversation keeps at most 20 jobs (oldest finished ones are dropped).",
                "A script becomes a background job when started with background: true, when a new message arrives while it runs, or when Stop is pressed. When a job finishes, a hidden note with its result is delivered to the conversation automatically."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "note": "The JobView as it stands. When the job settled it has `waited: true`; when the timeout ran out it still shows status running and instead has a `note`.",
                "fields": [
                  {
                    "name": "id",
                    "type": "string",
                    "note": "Job id, e.g. job_1a2b3c4d."
                  },
                  {
                    "name": "chatId",
                    "type": "string",
                    "note": "The conversation that owns it."
                  },
                  {
                    "name": "title",
                    "type": "string",
                    "note": "One-line description from the background call."
                  },
                  {
                    "name": "machine",
                    "type": "string",
                    "note": "Machine the script runs on."
                  },
                  {
                    "name": "status",
                    "type": "string",
                    "note": "One of \"running\", \"done\", \"failed\" or \"stopped\"."
                  },
                  {
                    "name": "startedAt",
                    "type": "number",
                    "note": "Start time, ms since the Unix epoch."
                  },
                  {
                    "name": "finishedAt",
                    "type": "number",
                    "optional": true,
                    "note": "Present once finished, ms since the Unix epoch; omitted while running."
                  },
                  {
                    "name": "durationMs",
                    "type": "number",
                    "note": "Elapsed milliseconds (0 while running)."
                  },
                  {
                    "name": "ok",
                    "type": "boolean",
                    "note": "true when the script finished without an error (false while running/failed/stopped)."
                  },
                  {
                    "name": "code",
                    "type": "string",
                    "note": "The script source as it was run."
                  },
                  {
                    "name": "output",
                    "type": "string",
                    "optional": true,
                    "note": "The formatted execution output; omitted from jobs.list rows, and absent until the job finishes."
                  },
                  {
                    "name": "error",
                    "type": "string",
                    "optional": true,
                    "note": "The error message when failed (or \"Stopped.\" when stopped); absent when running or done."
                  },
                  {
                    "name": "waited",
                    "type": "boolean",
                    "optional": true,
                    "note": "true when the job finished within the wait (the call returned on settle)."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "optional": true,
                    "note": "Present only when the wait timed out: says how long it waited and to wait again, check jobs.list or stop it."
                  }
                ]
              },
              "errors": [
                "\"`id` is required: the job id, e.g. \"job_1a2b3c4d\". — id missing or blank.",
                "`{id}` is not a job of this conversation. jobs.list() has this conversation's jobs. — the id belongs to another conversation.",
                "There is no job called `{id}` in this conversation. {details} — unknown id; details names the jobs here or says there are none.",
                "Background jobs run in Hook on a computer. Run the script in the foreground here, without `background`. — Hook Web refuses jobs.* with this sentence.",
                "the turn was stopped — the calling script was cancelled/timed out while waiting."
              ],
              "notes": [
                "Jobs belong to the conversation that started the script and live in the process's memory; they are not synced across machines. Each conversation keeps at most 20 jobs (oldest finished ones are dropped).",
                "A script becomes a background job when started with background: true, when a new message arrives while it runs, or when Stop is pressed. When a job finishes, a hidden note with its result is delivered to the conversation automatically.",
                "timeout is in seconds: default 120, clamped to at most 600 (values below 1 fall back to the default). Waiting does not restart the job."
              ]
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
            },
            "documentation": {
              "returns": {
                "type": "object",
                "fields": [
                  {
                    "name": "id",
                    "type": "string",
                    "note": "The job id."
                  },
                  {
                    "name": "stopped",
                    "type": "boolean",
                    "note": "true when the job was still running and was told to stop; false when it had already finished."
                  },
                  {
                    "name": "note",
                    "type": "string",
                    "note": "\"The job was told to stop; its status becomes stopped when the script ends.\" or \"The job had already finished.\""
                  }
                ]
              },
              "errors": [
                "\"`id` is required: the job id, e.g. \"job_1a2b3c4d\". — id missing or blank.",
                "`{id}` is not a job of this conversation. jobs.list() has this conversation's jobs. — the id belongs to another conversation.",
                "There is no job called `{id}` in this conversation. {details} — unknown id; details names the jobs here or says there are none.",
                "Background jobs run in Hook on a computer. Run the script in the foreground here, without `background`. — Hook Web refuses jobs.* with this sentence."
              ],
              "notes": [
                "Jobs belong to the conversation that started the script and live in the process's memory; they are not synced across machines. Each conversation keeps at most 20 jobs (oldest finished ones are dropped).",
                "A script becomes a background job when started with background: true, when a new message arrives while it runs, or when Stop is pressed. When a job finishes, a hidden note with its result is delivered to the conversation automatically.",
                "Cancellation is asynchronous: status becomes stopped after the script notices, not immediately."
              ]
            }
        }),
    ]
}