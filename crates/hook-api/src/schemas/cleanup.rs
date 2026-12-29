//! Cleanup code registered during a turn and run automatically when the turn
//! ends.
//!
//! Schemas only: what the functions take and answer. The board, the runner and
//! the transcript note live in `hook-core` (`cleanup.rs`), next to the turn
//! that ends.

use serde_json::{json, Value};

fn pending_steps(field: &str) -> Value {
    json!({
        "name": field,
        "type": "array",
        "note": "Every cleanup step of this conversation now pending, last-registered first (the order they will run in).",
        "items": {
            "type": "object",
            "fields": [
                { "name": "name", "type": "string", "note": "The step's label." },
                { "name": "machine", "type": "string", "note": "The machine the step runs on." },
                { "name": "timeout", "type": "number", "note": "Seconds the step may run before it is reported as timed out." }
            ]
        }
    })
}

/// The three functions the agent sees under `cleanup.*`.
pub fn definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "cleanup_add",
                "description": "Register a cleanup step that runs automatically when this turn ends — after the reply is shown, and also when the turn is stopped or fails. Use it for every change you make only to test or inspect something and the person did not ask to keep: a window marked always-on-top or moved, a temporary file or folder, a process or server you started, a setting you toggled. The step runs on the same machine as this script, with the same host functions (fs, shell.run, ...). Give `name` (a short label, unique among the pending steps; a second step with the same name replaces the first) and `code` (a script in the same TypeScript dialect you write here, run as its own script with the same functions and `return`), or `fn` (a function — its source text is sent, so it must be self-contained and cannot use variables from this script). Steps run last-registered first, each once, each with its own timeout (default 20 seconds); a failing step does not stop the rest. The transcript shows what ran and what each step returned. cleanup.list() shows what is pending and cleanup.remove({ name }) cancels a step before the turn ends.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "A short label for the step, e.g. \"restore window topmost\" or \"remove the temp folder\"." },
                        "code": { "type": "string", "description": "The cleanup script, in the same dialect execute_code takes. Runs on the machine this script runs on, with the same host functions." },
                        "fn": {
                            "anyOf": [{ "type": "string" }, { "type": "object" }],
                            "description": "A cleanup function, e.g. async () => { await shell.run({ shell: \"powershell\", command: \"...\" }); }. It is sent as its own source text and called when the turn ends, so it must not use variables from this script; inline the values you need, or pass `code`."
                        },
                        "timeout": { "type": "number", "description": "Seconds the step may take before it is reported as timed out. Default 20, at most 120." }
                    },
                    "required": ["name"],
                    "additionalProperties": false
                }
            },
            "documentation": {
                    "returns": {
                        "type": "object",
                        "fields": [
                            { "name": "registered", "type": "boolean", "note": "Always true: the step is pending and will run when the turn ends." },
                            { "name": "name", "type": "string", "note": "The step's label, as given (trimmed)." },
                            pending_steps("pending")
                        ]
                    },
                    "errors": [
                        "\"`name` is required: one short label for the step, e.g. \\\"restore window topmost\\\". — name missing or blank.",
                        "`name` is too long for a label; keep it under 120 characters.",
                        "`cleanup.add` needs `code` (a script in the same dialect as execute_code) or `fn` (a function). — neither given, or code is blank.",
                        "The cleanup script is too long (N bytes; at most 131072).",
                        "Cleanup code runs after the turn has ended and cannot register, list or cancel cleanup steps. — called from inside a cleanup step.",
                        "Cleanup is only available inside a conversation's turn. — a script run with no turn behind it.",
                        "The machine running this turn could not be reached to record the cleanup step: ... — the forwarding relay call failed; the script can catch this and report the change was not registered.",
                        "Could not save the cleanup steps: ... — the board file could not be written on the machine running the turn.",
                        "Cleanup steps run after the turn on the machine that ran the script, with its files and shell to put back. A browser tab has neither; run the script in Hook on a computer. — Hook Web refuses cleanup.*."
                    ],
                    "notes": [
                        "The step is recorded on the machine running the turn: called from a script on another machine it goes through the relay to that machine's board, and when the turn ends it runs back on the machine it was registered from over the same code.run relay call.",
                        "A pending step with the same name in this conversation is replaced, so a retried registration leaves one step.",
                        "Steps run after the reply is shown and after a stopped or failed turn too; each runs once with its own timeout (default 20s, at most 120s), last-registered first, and one failing does not stop the rest.",
                        "A `fn` is sent as its own source text and called on its own; it cannot see variables from the script that registered it. A step runs with the same host functions as execute_code (fs, shell, ...) except cleanup.* itself, and may not register more cleanup.",
                        "The results appear in the conversation as a hidden system note after the steps run (and at the next start if the app quit before they ran).",
                        "A step on another machine is carried by one relay call, so it is capped at 50 seconds there; the model's own timeout applies on the machine the script runs on.",
                    ]
                }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "cleanup_list",
                "description": "List the cleanup steps registered this turn that have not run yet, in the order they will run (last-registered first). Each row has the step's name, the machine it will run on and its timeout in seconds. Use it before finishing, or before cleanup.remove.",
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
                            pending_steps("steps"),
                            { "name": "note", "type": "string", "note": "Either \"No cleanup steps are pending for this conversation.\" or a reminder that they run when the turn ends and cleanup.remove cancels one." }
                        ]
                    },
                    "errors": [
                        "Cleanup code runs after the turn has ended and cannot register, list or cancel cleanup steps. — called from inside a cleanup step.",
                        "Cleanup is only available inside a conversation's turn. — a script run with no turn behind it.",
                        "The machine running this turn could not be reached to record the cleanup step: ... — the forwarding relay call failed.",
                        "Cleanup steps run after the turn on the machine that ran the script, with its files and shell to put back. A browser tab has neither; run the script in Hook on a computer. — Hook Web refuses cleanup.*."
                    ],
                    "notes": [
                        "The list is the conversation's board on the machine running the turn, so a script on another machine asks that machine over the relay.",
                        "Pending means registered and not yet run; a step that is running right now is not listed."
                    ]
                }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "cleanup_remove",
                "description": "Cancel a pending cleanup step of this turn by name, before the turn ends. The step will not run. cleanup.list shows the pending names.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "name": { "type": "string", "description": "The name the step was registered with." }
                    },
                    "required": ["name"],
                    "additionalProperties": false
                }
            },
            "documentation": {
                    "returns": {
                        "type": "object",
                        "fields": [
                            { "name": "removed", "type": "boolean", "note": "Always true: the step was cancelled and will not run." },
                            { "name": "name", "type": "string", "note": "The cancelled step's label." },
                            pending_steps("pending")
                        ]
                    },
                    "errors": [
                        "\"`name` is required: the name the step was registered with.\" — name missing or blank.",
                        "No pending cleanup step called `{name}` in this conversation. {details} — unknown name; details lists the pending names or says nothing is pending.",
                        "Cleanup code runs after the turn has ended and cannot register, list or cancel cleanup steps. — called from inside a cleanup step.",
                        "Cleanup is only available inside a conversation's turn. — a script run with no turn behind it.",
                        "The machine running this turn could not be reached to record the cleanup step: ... — the forwarding relay call failed.",
                        "Cleanup steps run after the turn on the machine that ran the script, with its files and shell to put back. A browser tab has neither; run the script in Hook on a computer. — Hook Web refuses cleanup.*."
                    ],
                    "notes": [
                        "Cancelling a step whose code was the only undo for a change leaves that change in place — cancel only a step that is no longer needed.",
                        "Removing a name that is not pending is an error that lists the pending names."
                    ]
                }
        }),
    ]
}