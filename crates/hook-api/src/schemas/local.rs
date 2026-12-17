//! The machine-local family: `fs.*`, `shell.run` and `cwd.*`.
//!
//! Schemas only: what a function takes and returns. The code that runs one
//! stays in `hook-core`, next to the data it reads.

use serde_json::{json, Value};


pub fn handles(path: &str) -> bool {
    matches!(
        path,
        "fs.read"
            | "fs.write"
            | "fs.list"
            | "fs.stat"
            | "fs.mkdir"
            | "fs.remove"
            | "fs.rename"
            | "shell.run"
            | "cwd.get"
            | "cwd.set"
    )
}


pub fn definitions() -> Vec<Value> {
    vec![
        json!({
            "type": "function",
            "function": {
                "name": "fs.read",
                "description": "Read a text file. A relative path resolves against the working directory. `offset` is a 1-based line number and `limit` a line count, so a large file can be read in pieces. Returns the path, the text, the first line and the total line count.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File to read." },
                        "offset": { "type": "integer", "minimum": 1, "description": "The first line to return. 1 by default." },
                        "limit": { "type": "integer", "minimum": 1, "maximum": 20000, "description": "How many lines to return. 2000 by default." }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.write",
                "description": "Write a text file, replacing it and creating parent folders. A relative path resolves against the working directory. Read a file before replacing it when you are changing existing work.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File to write." },
                        "content": { "type": "string", "description": "The complete new text." }
                    },
                    "required": ["path", "content"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.list",
                "description": "List a folder: names, paths, whether each entry is a file or a folder, and the size of a file. Folders come first. Use it to find your way; read a file before changing it.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Folder to list. The working directory by default." }
                    },
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.stat",
                "description": "Say whether a path exists, whether it is a file or a folder, its size and when it was last modified. A missing path answers `exists: false` instead of an error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.mkdir",
                "description": "Create a folder and any missing parents.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.remove",
                "description": "Remove a file or a folder. A folder needs `recursive: true` and is then removed with everything in it. This is permanent: ask the user first when they did not name the thing to delete.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" },
                        "recursive": { "type": "boolean", "description": "Remove a folder and its contents. Required for a non-empty folder." }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "fs.rename",
                "description": "Move or rename a file or folder. The destination's parent folders are created.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "from": { "type": "string" },
                        "to": { "type": "string" }
                    },
                    "required": ["from", "to"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "shell.run",
                "description": "Run a shell command in the working directory and return its exit code, stdout and stderr. Windows uses `cmd /C`; other systems use `sh -c`. The command gets no stdin, and `GIT_TERMINAL_PROMPT=0`. Output is capped at 64 KB per stream. `timeout_ms` defaults to 120000 and may not exceed 600000; the execution's own timeout can end it sooner.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "The command line, exactly as a shell would read it." },
                        "cwd": { "type": "string", "description": "Run here instead of the working directory." },
                        "timeout_ms": { "type": "integer", "minimum": 1000, "maximum": 600000 }
                    },
                    "required": ["command"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "cwd.get",
                "description": "The directory this conversation's scripts and relative paths resolve against, on this machine.",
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
                "name": "cwd.set",
                "description": "Move this conversation's working directory on this machine. A path means nothing on another machine, so each machine keeps its own.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string" }
                    },
                    "required": ["path"],
                    "additionalProperties": false
                }
            }
        }),
    ]
}
