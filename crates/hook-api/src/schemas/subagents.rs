//! Starting and driving another conversation of the same engine.
//!
//! Schemas only: what a function takes and returns. The code that runs one
//! stays in `hook-core`, next to the data it reads.

use serde_json::{json, Value};

/// The five functions the agent sees under `agents.*`.
pub fn definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "agents_spawn",
                "description": "Start a sub-agent: another conversation running the same engine, with its own task, machine and working directory. It runs in the background; use agents.list, agents.wait, agents.send and agents.stop to work with it. Spawn more than one when the work splits into independent pieces.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "task": {
                            "type": "string",
                            "description": "The complete brief: the goal, the constraints, anything the user said that matters, and how to verify success. The child sees only this, not the parent conversation."
                        },
                        "cwd": {
                            "type": "string",
                            "description": "Optional working directory for the child, on the machine running this script."
                        },
                        "title": {
                            "type": "string",
                            "description": "Optional short label for the sidebar tree, three to six words."
                        }
                    },
                    "required": ["task"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "agents_list",
                "description": "List the sub-agents spawned by this conversation, with their state and a short summary. Use it to see what is still running or to find an id for send, wait or stop.",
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
                "name": "agents_send",
                "description": "Send a message to a sub-agent of this conversation. It becomes a user message in the child's own conversation; the child answers it on its next turn.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The id from agents.spawn or agents.list." },
                        "message": { "type": "string", "description": "The instruction, answer or extra context." }
                    },
                    "required": ["id", "message"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "agents_wait",
                "description": "Wait for a sub-agent to finish, up to the given number of seconds. Returns its state and final message. A child that is still working when the wait ends keeps running.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The id from agents.spawn or agents.list." },
                        "timeout": { "type": "number", "description": "Seconds to wait, 1 to 300. Default 120." }
                    },
                    "required": ["id"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "agents_stop",
                "description": "Stop a sub-agent of this conversation. The child's current script is cancelled and its conversation is marked stopped.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "string", "description": "The id from agents.spawn or agents.list." }
                    },
                    "required": ["id"],
                    "additionalProperties": false
                }
            }
        }),
    ]
}
