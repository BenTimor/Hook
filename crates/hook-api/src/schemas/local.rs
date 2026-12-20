//! The machine-local family: `fs.*`, `shell.run`, `cwd.*` and `scratch.*`.
//!
//! Schemas only: what a function takes and returns. The code that runs one
//! stays in `hook-core`, next to the data it reads.

use serde_json::{json, Value};


pub fn handles(path: &str) -> bool {
    matches!(
        path,
        "fs.read"
            | "fs.write"
            | "fs.edit"
            | "fs.list"
            | "fs.stat"
            | "fs.mkdir"
            | "fs.remove"
            | "fs.rename"
            | "fs.search"
            | "shell.run"
            | "cwd.get"
            | "cwd.set"
            | "scratch.set"
            | "scratch.get"
            | "scratch.list"
            | "scratch.delete"
            | "scratch.clear"
            | "scratch.dir"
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
                "name": "fs.edit",
                "description": "Change a text file by replacing exact runs of text, without rewriting the whole file. Each edit names `old`, the exact text to find, and `new`, what goes in its place (an empty `new` removes it). An edit whose `old` is missing, or matches more than once and names no `occurrence`, is refused with the lines that are close, and nothing is written. Line endings do not have to match: an anchor or a replacement written with plain newlines is matched and written in the file's own (LF or CRLF). `ifUnchangedSince` takes the `modified` number a previous call returned and refuses the edit when the file has changed since, so another writer's work is not overwritten. Edits run in order, each on the result of the one before. Returns the line each edit changed, the file's new size and its new `modified`.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "File to edit." },
                        "edits": {
                            "type": "array",
                            "minItems": 1,
                            "description": "The replacements, applied in order.",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "old": { "type": "string", "description": "The exact text to replace. It must appear once, unless `occurrence` says which match." },
                                    "new": { "type": "string", "description": "What to put in its place. An empty string removes the text." },
                                    "occurrence": { "type": "integer", "minimum": 1, "description": "Which match to replace, counting from 1, when `old` appears more than once." }
                                },
                                "required": ["old", "new"],
                                "additionalProperties": false
                            }
                        },
                        "ifUnchangedSince": { "type": "integer", "description": "Refuse the edit unless the file's `modified` is still this number, as `fs.stat` and `fs.edit` return it." }
                    },
                    "required": ["path", "edits"],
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
                "name": "fs.search",
                "description": "Search the text of files under a folder for a regular expression, returning every matching line with its path and line number. An empty `matches` means searched and found nothing. `glob` narrows the files (e.g. `*.ts`, `src/**/*.rs`). Binary files and `.git`, `node_modules`, `target`, `dist`, `build`, `vendor` and `__pycache__` are skipped.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "Folder to search. The working directory by default." },
                        "regex": { "type": "string", "description": "The pattern to look for, as a regular expression." },
                        "glob": { "type": "string", "description": "Only files whose name (or path, when the glob contains `/`) matches. `**` crosses folders." },
                        "ignoreCase": { "type": "boolean", "description": "Compare without regard to case. False by default." },
                        "maxResults": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "The most matching lines to return. 200 by default; `truncated` says when more were found." }
                    },
                    "required": ["regex"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "shell.run",
                "description": "Run a shell command and return what ran, its exit status and both output streams. `shell` picks the interpreter: `cmd` (the default on Windows), `powershell`, `sh` (the default elsewhere) or `bash`. `cmd` and `powershell` read the command from a temporary script file, so quotes, pipes and `%VAR%` mean exactly what they say.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "The command, exactly as the chosen shell would read it. Not a command line that has already been quoted for a shell." },
                        "shell": {
                            "type": "string",
                            "enum": ["cmd", "powershell", "sh", "bash"],
                            "description": "Which interpreter reads the command. `cmd` on Windows and `sh` elsewhere by default."
                        },
                        "cwd": { "type": "string", "description": "Run here instead of the working directory." },
                        "timeout_ms": { "type": "integer", "minimum": 1000, "maximum": 600000, "description": "How long to let it run. 120000 by default; the execution's own timeout can end it sooner." }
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
        json!({
            "type": "function",
            "function": {
                "name": "scratch.set",
                "description": "Store a JSON value under a key for this conversation. It survives between scripts and app restarts, is never shared with another conversation, and stays on this machine.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string", "description": "The name to store it under, e.g. `roadmap-tasks`." },
                        "value": { "description": "Any JSON value: a string, a number, a list or an object. 64 KB at most, and 1 MB in the whole conversation." }
                    },
                    "required": ["key", "value"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "scratch.get",
                "description": "Read a value this conversation stored. `found: false` means nothing is stored under that key, which is not an error.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string" }
                    },
                    "required": ["key"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "scratch.list",
                "description": "List what this conversation stores: each key, its JSON type and its size, with the totals and the size limits.",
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
                "name": "scratch.delete",
                "description": "Remove one value this conversation stored. `existed` says whether there was anything to remove.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "key": { "type": "string" }
                    },
                    "required": ["key"],
                    "additionalProperties": false
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "scratch.clear",
                "description": "Empty this conversation's scratch: every stored value and every file in its working folder. Nothing else is touched, so it is the way to start a long job over.",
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
                "name": "scratch.dir",
                "description": "A folder this conversation alone owns, for files one script should leave for the next. It is created on first use and removed when the conversation is deleted.",
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": false
                }
            }
        }),
    ]
}
